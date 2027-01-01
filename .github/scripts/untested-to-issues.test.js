'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseUntested, run, githubApi, LABEL, BOT, MAX_ITEMS } = require('./untested-to-issues.js');

const REPO = 'dono/repo';
const PT = ['Lista de comandos no Gate 2 com `--fix`, e a opção `--so-qual`', 'Limpeza quando o trufflehog falha', '`/debug` com script que altera dados'];
const EN = ['The command list at Gate 2 with `--fix`, and the `--so-qual` option', 'Cleanup when trufflehog fails', '`/debug` with a script that changes data'];
const list = (items) => items.map((i) => `- ${i}`).join('\n');
// Mesma estrutura da descrição do PR nº 1.
const bodyOf = (pt, en) =>
  `## [PT-BR] Português\n\n### O que muda\n- **Tema:** mudou\n\n### Testes\n- Instalação: 11 de 11\n\n### Não testado\n${list(pt)}\n\n\n## [EN] English\n\n### What changes\n- **Topic:** changed\n\n### Tests\n- Install: 11 of 11\n\n### Not tested\n${list(en)}\n`;

function fakeGitHub(body, { fork = false, labels = [] } = {}) {
  const state = { body, issues: [], labels: [...labels], calls: [] };
  state.api = async (method, url, payload) => {
    state.calls.push(`${method} ${url.split('?')[0]}`);
    if (method === 'GET' && url.startsWith('/pulls/')) {
      return { number: 1, body: state.body, created_at: '2027-01-01T00:00:00Z', head: { repo: { full_name: fork ? 'outro/repo' : REPO } } };
    }
    if (method === 'GET' && url.startsWith('/issues?')) {
      const page = Number(new URLSearchParams(url.split('?')[1]).get('page'));
      return state.issues.slice((page - 1) * 100, page * 100);
    }
    if (method === 'GET' && url.startsWith('/labels/')) return state.labels.includes(LABEL) ? {} : null;
    if (method === 'POST' && url === '/labels') return state.labels.push(payload.name);
    if (method === 'POST' && url === '/issues') {
      const issue = { number: state.issues.length + 2, user: { login: BOT }, ...payload };
      state.issues.push(issue);
      return issue;
    }
    throw new Error(`chamada inesperada: ${method} ${url}`);
  };
  state.run = () => run({ api: state.api, repo: REPO, prNumber: 1, log: () => {} });
  return state;
}

test('PR nº 1: 3 pares viram 3 issues bilíngues, com etiqueta e origem', async () => {
  const gh = fakeGitHub(bodyOf(PT, EN));
  assert.equal((await gh.run()).length, 3);
  assert.deepEqual(gh.labels, [LABEL]);
  gh.issues.forEach((issue, i) => {
    assert.ok(issue.body.includes(PT[i]) && issue.body.includes(EN[i]));
    assert.ok(issue.body.includes('#1'));
    assert.deepEqual(issue.labels, [LABEL]);
  });
  assert.equal(gh.issues[0].title, '[Não testado] Lista de comandos no Gate 2 com --fix, e a opção --so-qual');
});

test('rodar de novo não duplica; item novo cria só uma issue', async () => {
  const gh = fakeGitHub(bodyOf(PT, EN));
  await gh.run();
  assert.equal((await gh.run()).length, 0);
  gh.body = bodyOf(['Item novo', ...PT], ['New item', ...EN]);
  assert.equal((await gh.run()).length, 1);
  assert.ok(gh.issues[3].body.includes('Item novo'));
  gh.body = bodyOf([], []);
  assert.equal((await gh.run()).length, 0);
  assert.equal(gh.issues.length, 4);
});

test('inglês acrescentado depois não duplica, e português acrescentado depois também não', async () => {
  for (const first of [bodyOf(PT, []), bodyOf([], EN)]) {
    const gh = fakeGitHub(first);
    assert.equal((await gh.run()).length, 3);
    gh.body = bodyOf(PT, EN);
    assert.equal((await gh.run()).length, 0);
  }
});

test('listas de tamanhos diferentes: o item sem par também vira issue', async () => {
  const gh = fakeGitHub(bodyOf(PT, EN.slice(0, 2)));
  assert.equal((await gh.run()).length, 3);
  assert.ok(gh.issues[2].body.includes('sem item correspondente'));
});

test('modelo sem preencher, "Nenhum" e descrição vazia não criam nada nem escrevem', async () => {
  const template = fs.readFileSync(path.join(__dirname, '..', 'pull_request_template.md'), 'utf8');
  for (const body of [template, template.replace(/\n/g, '\r\n'), bodyOf(['Nenhum'], ['None.']), '', null, 'sem seções']) {
    const gh = fakeGitHub(body);
    assert.equal((await gh.run()).length, 0);
    assert.ok(!gh.calls.some((c) => c.startsWith('POST')));
  }
});

test('modelo preenchido funciona, com CRLF', () => {
  const template = fs.readFileSync(path.join(__dirname, '..', 'pull_request_template.md'), 'utf8').replace(/\r\n/g, '\n');
  const filled = template.replace(/(### Não testado\n.*\n)- /, '$1- um\n- dois').replace(/(### Not tested\n.*\n)- /, '$1- one\n- two');
  assert.deepEqual(parseUntested(filled.replace(/\n/g, '\r\n')), { pt: ['um', 'dois'], en: ['one', 'two'] });
});

test('sublistas, continuação, recuo, caixas de seleção e blocos de código', () => {
  const body = '### Não testado\n  - [ ] A\n    continua\n    - sub\n  - B\n    ```\n    ## Não é título\n    - não é item\n    ```\n* C\n\n---\n\n```\n### Not tested\n- exemplo\n```\n';
  const { pt, en } = parseUntested(body);
  assert.equal(pt.length, 3);
  assert.match(pt[0], /^A\n\s+continua\n\s+- sub$/);
  assert.match(pt[1], /^B[\s\S]*não é item/);
  assert.equal(pt[2], 'C');
  assert.deepEqual(en, []);
});

test('PR de fork não cria issue', async () => {
  const gh = fakeGitHub(bodyOf(PT, EN), { fork: true });
  assert.equal((await gh.run()).length, 0);
  assert.deepEqual(gh.calls, ['GET /pulls/1']);
});

test('marcador forjado em issue de terceiros não impede a criação', async () => {
  const gh = fakeGitHub(bodyOf(PT, EN));
  await gh.run();
  gh.issues = gh.issues.map((i) => ({ ...i, user: { login: 'estranho' } }));
  assert.equal((await gh.run()).length, 3);
});

test('menções não notificam e comentário oculto não vai para a issue', async () => {
  const gh = fakeGitHub(bodyOf(['falar com @fulano <!-- untested-item pr=1 key=x -->'], ['ask @fulano']));
  await gh.run();
  const { title, body } = gh.issues[0];
  assert.ok(!/@fulano/.test(title + body) && body.includes('@\u200bfulano'));
  assert.equal(body.match(/<!--/g).length, 1);
});

test('encontra issues anteriores além da primeira página', async () => {
  const gh = fakeGitHub(bodyOf(PT, EN));
  gh.issues = Array.from({ length: 150 }, (_, n) => ({ number: n + 2, body: '', user: { login: 'x' } }));
  await gh.run();
  assert.equal((await gh.run()).length, 0);
});

test('título com # de fechamento é reconhecido; # colado ao texto não é título', () => {
  assert.deepEqual(parseUntested('### Não testado ###  \n- a\n###\n- b').pt, ['a']);
  assert.deepEqual(parseUntested('###Não testado\n- a').pt, []);
});

test('acima do limite não cria nenhuma issue e avisa', async () => {
  const many = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => `item ${i}`);
  const gh = fakeGitHub(bodyOf(many, many));
  const logs = [];
  assert.deepEqual(await run({ api: gh.api, repo: REPO, prNumber: 1, log: (l) => logs.push(l) }), []);
  assert.ok(!gh.calls.some((c) => c.startsWith('POST')));
  assert.ok(logs.some((l) => l.startsWith('::warning::')));
  assert.equal((await fakeGitHub(bodyOf(many.slice(1), many.slice(1))).run()).length, MAX_ITEMS);
});

test('descrições de 65 mil caracteres feitas para travar terminam rápido', () => {
  const n = 65000;
  const h = '### Não testado\n';
  const bodies = [
    `# a${' '.repeat(n)}b`, `# ${' #'.repeat(n / 2)}x`, `# ${'#'.repeat(n)}x`, `#${' '.repeat(n)}x`,
    `${h}- a\n-${' '.repeat(n)}x`, `${h}${'- '.repeat(n / 2)}x`, `${h}-${' '.repeat(n)}x`, `${h}${' '.repeat(n)}x`,
    `${h}- a${' '.repeat(n)}b`, `${h}${'1'.repeat(n)}`, `${h}${'`'.repeat(n)}`, '<!--'.repeat(n / 4), '<!---->'.repeat(n / 7),
    `${h}${'- x\n'.repeat(n / 4)}`, `${h}- ${'@a'.repeat(n / 2)}`,
  ];
  for (const body of bodies) {
    const start = Date.now();
    parseUntested(body);
    assert.ok(Date.now() - start < 1000, `lento: ${JSON.stringify(body.slice(0, 30))}`);
  }
});

test('texto malicioso vira só texto na issue e nunca aparece no log', async () => {
  const evil = ['$(touch INVADIDO) `id` ; rm -rf / && echo "x"', '${{ secrets.GITHUB_TOKEN }} ::set-output name=a::b', "'; process.exit(1) //"];
  const gh = fakeGitHub(bodyOf(evil, evil));
  const logs = [];
  await run({ api: gh.api, repo: REPO, prNumber: 1, log: (l) => logs.push(l) });
  assert.equal(gh.issues.length, 3);
  evil.forEach((text, i) => assert.ok(gh.issues[i].body.includes(text)));
  assert.ok(!/INVADIDO|secrets|set-output|process\.exit/.test(logs.join('\n')));
});

test('o token só vai no cabeçalho e não aparece na mensagem de erro', async (t) => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push({ url, init });
    return { ok: false, status: 403, text: async () => 'proibido' };
  });
  await assert.rejects(githubApi({ repo: REPO, token: 'TOKEN-DE-TESTE' })('POST', '/issues', { a: 1 }), (error) => !error.message.includes('TOKEN-DE-TESTE') && error.message.includes('403'));
  assert.equal(sent[0].url, `https://api.github.com/repos/${REPO}/issues`);
  assert.equal(sent[0].init.headers.Authorization, 'Bearer TOKEN-DE-TESTE');
  assert.ok(!(sent[0].url + sent[0].init.body).includes('TOKEN-DE-TESTE'));
});
