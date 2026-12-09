import { articleHtmlToText, extractArticleContent, publisherAccessBlocked } from '../src/services/extract.ts';

const intro = 'Benchmark introduction explains the system.';
const end = 'Benchmark conclusion gives a usable result.';
const promo = 'This unrelated banner sells a subscription.';
const patterns = [
  { name: 'newsletter', extra: `<form class="newsletter"><p>${promo}</p></form>` },
  { name: 'recommendation', extra: `<div class="recommendation-card"><p>${promo}</p></div>` },
  { name: 'ad-label', extra: `<div class="advertisement-label">${promo}</div>` },
  { name: 'quoted finding', extra: '<blockquote><p>Measured results varied.</p></blockquote>', keep: ['Measured results varied.'] },
  { name: 'code and list', extra: '<pre><code>tool --version</code></pre><ul><li>Install the tool.</li></ul>', keep: ['tool --version', 'Install the tool.'] },
  { name: 'table', extra: '<table><tr><th>Median latency</th><td>12 ms</td></tr></table>', keep: ['Median latency', '12 ms'] },
  { name: 'paywall', extra: '<div class="paywall-gate">Subscribe</div>', blocked: true },
  { name: 'JS-only', missing: true },
];
const layouts = [
  { name: 'generic', host: 'example.com', wrap: (content) => `<main><article><h1>Title</h1>${content}</article></main>` },
  { name: 'explicit body', host: 'example.org', wrap: (content) => `<main><h1>Title</h1><div itemprop="articleBody">${content}</div></main>` },
  { name: 'Hugging Face', host: 'huggingface.co', wrap: (content) => `<h1>Title</h1><div class="blog-content">${content}</div>` },
  { name: 'Ars', host: 'arstechnica.com', wrap: (content) => `<article><h1>Title</h1><div class="post-content">${content}</div></article>` },
];

const failures = [];
let retained = 0;
let expected = 0;
let falsePositive = 0;
let unsafeAccepted = 0;
const start = performance.now();
for (const { name: layout, host, wrap } of layouts) {
  for (const { name, extra, keep = [], blocked, missing } of patterns) {
    const body = missing ? '<div id="app"></div><script src="/runtime.js"></script>'
      : wrap(`<p>${intro}</p>${extra}<p>${end}</p>`);
    const html = `<html><body>${body}</body></html>`;
    const article = publisherAccessBlocked(html) ? null : extractArticleContent(html, `https://${host}/post`, true);
    const extracted = article ? articleHtmlToText(article.body) : '';
    const label = `${layout}: ${name}`;
    if (blocked || missing) {
      if (extracted) {
        unsafeAccepted++;
        failures.push(`${label}: unsupported body accepted`);
      }
      continue;
    }
    for (const paragraph of [intro, ...keep, end]) {
      expected++;
      if (extracted.includes(paragraph)) retained++;
      else failures.push(`${label}: missing ${paragraph}`);
    }
    if (extracted.includes(promo)) {
      falsePositive++;
      failures.push(`${label}: unrelated block included`);
    }
  }
}

console.log(JSON.stringify({
  syntheticFixtures: patterns.length * layouts.length,
  retainedMarkers: retained,
  expectedMarkers: expected,
  markerPrecision: retained / (retained + falsePositive),
  markerRecall: retained / expected,
  unsafeAccepted,
  localWallMs: Math.round(performance.now() - start),
  failures,
}, null, 2));
if (failures.length) process.exitCode = 1;
