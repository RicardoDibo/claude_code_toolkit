'use strict';
// Abre uma issue para cada item de "Não testado" / "Not tested" na descrição de um PR.
// Usado por .github/workflows/untested-to-issues.yml. Testes: node --test .github/scripts/

const { createHash } = require('node:crypto');

const LABEL = 'nao-testado';
const BOT = 'github-actions[bot]';
const MAX_ITEMS = 30; // acima disso é mais provável um erro de colagem do que 30 pendências reais
const SECTIONS = { 'nao testado': 'pt', 'not tested': 'en' };
const EMPTY = new Set(['', 'nenhum', 'nenhuma', 'none', 'nada', 'nothing', 'n/a', 'na', '-']);

const normalize = (text) =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

// Zero-width space depois do @: o texto continua legível, mas ninguém é notificado.
const defuseMentions = (text) => text.replace(/@(?=\w)/g, '@\u200b');

// Título sem os # de fechamento. Laço em vez de regex: com muitos espaços, a regex travava o job.
function headingText(raw) {
  const text = raw.trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1;
  return text.slice(0, end).trim();
}

function parseUntested(body) {
  const items = { pt: [], en: [] };
  const lines = (body || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split('\n');
  let lang = null;
  let level = 0;
  let fence = null;
  let indent = 0;
  let current = null;

  for (const line of lines) {
    const mark = line.match(/^\s*(`{3,}|~{3,})/);
    if (mark) {
      if (!fence) fence = mark[1];
      else if (mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = null;
      if (current) current.push(line);
      continue;
    }
    if (fence) {
      if (current) current.push(line);
      continue;
    }

    const heading = line.match(/^ {0,3}(#{1,6})(?:\s(.*))?$/);
    if (heading) {
      current = null;
      const found = SECTIONS[normalize(headingText(heading[2] || ''))];
      if (found) {
        lang = found;
        level = heading[1].length;
      } else if (heading[1].length <= level) {
        lang = null;
      }
      continue;
    }
    if (!lang) continue;

    if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      current = null; // linha horizontal
      continue;
    }
    const bullet = line.match(/^( *)(?:[-*+]|\d+[.)])(?:\s+(.*))?$/);
    if (bullet && (!current || bullet[1].length <= indent + 1)) {
      if (!current) indent = bullet[1].length;
      current = [(bullet[2] || '').replace(/^\[[ xX]\]\s+/, '')];
      items[lang].push(current);
    } else if (current) {
      current.push(line); // continuação ou sublista do item atual
    }
  }

  const clean = (list) =>
    list
      .map((parts) => parts.join('\n').trim())
      .filter((text) => !EMPTY.has(normalize(text).replace(/\.$/, '')));
  return { pt: clean(items.pt), en: clean(items.en) };
}

const keyOf = (lang, text) =>
  `${lang}:${createHash('sha256').update(normalize(text)).digest('hex').slice(0, 16)}`;

function pairItems({ pt, en }) {
  return Array.from({ length: Math.max(pt.length, en.length) }, (_, i) => ({ pt: pt[i], en: en[i] }));
}

const markerOf = (pr, key) => `<!-- untested-item pr=${pr} key=${key} -->`;

function buildIssue(pr, item) {
  const text = item.pt || item.en;
  const plain = text.split('\n')[0].replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
  const short = plain.length > 100 ? `${plain.slice(0, 99).trimEnd()}…` : plain;
  const missing = '_(sem item correspondente no PR / no matching item in the PR)_';
  const key = item.pt ? keyOf('pt', item.pt) : keyOf('en', item.en);
  const body = [
    `**Origem / Source:** #${pr.number}`,
    '',
    '### [PT-BR] Não testado',
    item.pt ? defuseMentions(item.pt) : missing,
    '',
    '### [EN] Not tested',
    item.en ? defuseMentions(item.en) : missing,
    '',
    '---',
    'Criada automaticamente a partir da descrição do PR. Feche quando o item for testado.',
    'Created automatically from the PR description. Close it once the item is tested.',
    '',
    markerOf(pr.number, key),
  ].join('\n');
  return { title: defuseMentions(`[Não testado] ${short}`), body, labels: [LABEL] };
}

async function existingKeys(api, pr) {
  const keys = new Set();
  const marker = new RegExp(`<!-- untested-item pr=${pr.number} key=(\\S+) -->`);
  for (let page = 1; ; page += 1) {
    const list = await api('GET', `/issues?state=all&since=${pr.created_at}&per_page=100&page=${page}`);
    for (const issue of list) {
      // Só vale o marcador das issues da própria automação: qualquer pessoa pode abrir issue aqui.
      if (issue.pull_request || !issue.user || issue.user.login !== BOT) continue;
      const found = (issue.body || '').match(marker);
      if (found) keys.add(found[1]);
    }
    if (list.length < 100) return keys;
  }
}

async function ensureLabel(api) {
  if (await api('GET', `/labels/${LABEL}`, undefined, [404])) return;
  await api('POST', '/labels', {
    name: LABEL,
    color: 'FBCA04',
    description: 'Item declarado como não testado em um PR / Declared as not tested in a PR',
  });
}

async function run({ api, repo, prNumber, log = console.log }) {
  const pr = await api('GET', `/pulls/${prNumber}`);
  if (!pr.head.repo || pr.head.repo.full_name !== repo) {
    log(`PR #${prNumber} vem de um fork: nenhuma issue é criada.`);
    return [];
  }
  const parsed = parseUntested(pr.body);
  log(`PR #${prNumber}: ${parsed.pt.length} item(ns) em PT-BR, ${parsed.en.length} em EN.`);
  if (parsed.pt.length && parsed.en.length && parsed.pt.length !== parsed.en.length) {
    log('::warning::As listas "Não testado" e "Not tested" têm tamanhos diferentes: confira os pares nas issues.');
  }
  const items = pairItems(parsed);
  if (!items.length) return [];
  if (items.length > MAX_ITEMS) {
    log(`::warning::${items.length} itens não testados, acima do limite de ${MAX_ITEMS}: nenhuma issue foi criada.`);
    return [];
  }

  const seen = await existingKeys(api, pr);
  const fresh = items.filter((item) => {
    const keys = ['pt', 'en'].filter((l) => item[l]).map((l) => keyOf(l, item[l]));
    if (keys.some((key) => seen.has(key))) return false;
    seen.add(keys[0]);
    return true;
  });
  log(`${items.length - fresh.length} já tinha(m) issue; ${fresh.length} a criar.`);
  if (!fresh.length) return [];

  await ensureLabel(api);
  const created = [];
  for (const item of fresh) {
    const issue = await api('POST', '/issues', buildIssue(pr, item));
    log(`Criada: #${issue.number}`);
    created.push(issue.number);
  }
  return created;
}

function githubApi({ repo, token, baseUrl = 'https://api.github.com' }) {
  return async (method, path, payload, allowed = []) => {
    const res = await fetch(`${baseUrl}/repos/${repo}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'untested-to-issues',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: payload && JSON.stringify(payload),
    });
    if (allowed.includes(res.status)) return null;
    if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${await res.text()}`);
    return res.json();
  };
}

module.exports = { parseUntested, pairItems, buildIssue, run, githubApi, LABEL, BOT, MAX_ITEMS };

if (require.main === module) {
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, GITHUB_API_URL: baseUrl, PR_NUMBER } = process.env;
  if (!repo || !token || !/^[1-9]\d*$/.test(PR_NUMBER || '')) {
    console.error('Defina GITHUB_REPOSITORY, GITHUB_TOKEN e PR_NUMBER (número do PR).');
    process.exit(1);
  }
  run({ api: githubApi({ repo, token, baseUrl }), repo, prNumber: Number(PR_NUMBER) }).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
