import { describe, expect, it } from 'vitest';
import { fitHost, releaseHost } from '../src/content/layout';
import {
  BUILTIN_PAGE_RULES,
  PAGE_RULE_GROUPS,
  isExcludedRulePath,
  matchBuiltinPageRule,
} from '../src/content/page-rules';
import { scanDocument } from '../src/content/segmenter';

function createDoc(html: string): Document {
  const doc = document.implementation.createHTMLDocument('test');
  doc.body.innerHTML = html;
  return doc;
}

describe('builtin page rules and segmenter filtering', () => {
  it('matches builtin site rules across P0-P3 hosts, path prefixes, wildcards, and exclude paths', () => {
    const gh = matchBuiltinPageRule('https://github.com/org/repo');
    expect(gh?.id).toBe('github');
    expect(isExcludedRulePath(gh!, 'https://github.com/org/repo')).toBe(false);
    expect(isExcludedRulePath(gh!, 'https://github.com/org/repo/settings')).toBe(true);
    expect(isExcludedRulePath(gh!, 'https://github.com/login')).toBe(true);

    // P0: 开发者平台与技术文档
    expect(matchBuiltinPageRule('https://www.npmjs.com/package/react')?.id).toBe('npmjs');
    expect(matchBuiltinPageRule('https://www.npmjs.com/search?q=react')).toBeNull();
    expect(matchBuiltinPageRule('https://math.stackexchange.com/questions/1')?.id).toBe(
      'stackoverflow',
    );
    expect(matchBuiltinPageRule('https://huggingface.co/openai/whisper-large-v3')?.id).toBe(
      'huggingface',
    );
    expect(matchBuiltinPageRule('https://developer.apple.com/documentation/swiftui')?.id).toBe(
      'apple-developer',
    );
    expect(matchBuiltinPageRule('https://developer.mozilla.org/en-US/docs/Web/API')?.id).toBe(
      'mdn',
    );
    expect(matchBuiltinPageRule('https://team.notion.site/Roadmap-123')?.id).toBe('notion');
    expect(matchBuiltinPageRule('https://chatgpt.com/c/123')?.id).toBe('ai-chat');
    expect(matchBuiltinPageRule('https://claude.ai/chat/123')?.id).toBe('ai-chat');

    // P1: 学术论文与知识检索
    expect(matchBuiltinPageRule('https://en.wikipedia.org/wiki/Translation')?.id).toBe('wikipedia');
    expect(matchBuiltinPageRule('https://scholar.google.com.hk/scholar?q=llm')?.id).toBe(
      'google-scholar',
    );
    expect(matchBuiltinPageRule('https://arxiv.org/html/2401.00001v1')?.id).toBe('arxiv');
    expect(matchBuiltinPageRule('https://www.google.co.jp/search?q=lexhalo')?.id).toBe(
      'google-search',
    );

    // P2: 社交、社区与 IM
    expect(matchBuiltinPageRule('https://discord.com/channels/1/2')?.id).toBe('discord');
    expect(matchBuiltinPageRule('https://discord.com/download')).toBeNull();
    expect(matchBuiltinPageRule('https://web.telegram.org/a/')?.id).toBe('telegram');
    expect(matchBuiltinPageRule('https://myteam.slack.com/archives/C123')?.id).toBe('slack');
    expect(matchBuiltinPageRule('https://www.linkedin.com/feed/')?.id).toBe('linkedin-feed');
    expect(matchBuiltinPageRule('https://www.linkedin.com/in/alice/')?.id).toBe('linkedin');

    // P3: 专栏、媒体与电商
    expect(matchBuiltinPageRule('https://stratechery.substack.com/p/demo')?.id).toBe('substack');
    const bbc = matchBuiltinPageRule('https://www.bbc.co.uk/news/world-123');
    expect(bbc?.id).toBe('bbc');
    expect(isExcludedRulePath(bbc!, 'https://www.bbc.co.uk/iplayer/episode/1')).toBe(true);
    expect(matchBuiltinPageRule('https://www.amazon.co.jp/dp/B000000000')?.id).toBe('amazon');
    expect(matchBuiltinPageRule('https://example.com/blog/post')).toBeNull();
  });

  it('translates README and About on GitHub while skipping file tree, sidebar counters, and tags', () => {
    const doc = createDoc(`
      <main>
        <h1 class="sr-only">org/repo</h1>
        <table class="Table-module__Box--abc">
          <tbody>
            <tr>
              <td class="react-directory-row-name-cell"><a>deploy</a></td>
              <td class="react-directory-row-commit-cell">
                <a href="/commit/1">docs(ssl): describe what a failed IP certificate leaves behind</a>
              </td>
              <td><relative-time>2 weeks ago</relative-time></td>
            </tr>
            <tr>
              <td class="react-directory-row-name-cell"><a>Dockerfile</a></td>
              <td class="react-directory-row-commit-cell">
                <p>fix(docker): build the main package, not main.go alone (#7362)</p>
              </td>
              <td><time>last week</time></td>
            </tr>
          </tbody>
        </table>
        <article class="markdown-body">
          <h2>Getting Started</h2>
          <p>Install the package and start the local server to preview changes.</p>
          <div class="blob-code">const ignoredCodeLine = "should not translate";</div>
          <p class="custom-skip">This paragraph is skipped by a user exclude selector.</p>
        </article>
        <div class="Layout-sidebar">
          <div class="BorderGrid-cell">
            <h2>About</h2>
            <p class="f4 my-3">A fast cross-platform control panel with clean configuration workflows.</p>
            <a class="topic-tag-link" href="/topics/reality">reality</a>
            <a class="topic-tag-link" href="/topics/wireguard">wireguard</a>
          </div>
          <div class="BorderGrid-cell">
            <h2><a href="/releases">Releases <span class="Counter">132</span></a></h2>
            <a role="link" href="/releases/tag/v3.12.0">v3.12.0 Latest</a>
          </div>
          <div class="BorderGrid-cell">
            <h2>Sponsor this project</h2>
            <div><a href="https://docs.github.com/sponsors">Learn more about GitHub Sponsors</a></div>
          </div>
          <div class="BorderGrid-cell">
            <h2>Deployments <span class="Counter">500+</span></h2>
            <h2>Packages <span class="Counter">1</span></h2>
          </div>
        </div>
      </main>
    `);

    const result = scanDocument(doc, 'page', ['.custom-skip'], 'https://github.com/org/repo');
    const texts = result.candidates.map((item) => item.text);

    expect(texts).toEqual([
      'Getting Started',
      'Install the package and start the local server to preview changes.',
      'A fast cross-platform control panel with clean configuration workflows.',
    ]);
  });

  it('returns no candidates on excluded GitHub routes such as repository settings', () => {
    const doc = createDoc(`
      <main>
        <article class="markdown-body">
          <p>Danger zone settings description that should stay untranslated.</p>
        </article>
      </main>
    `);

    const result = scanDocument(doc, 'page', [], 'https://github.com/org/repo/settings');
    expect(result.candidates).toEqual([]);
  });

  it('translates arXiv article sections while skipping authors, bibliography, and code listings', () => {
    const doc = createDoc(`
      <main>
        <div class="ltx_authors"><p>Alice Smith, Bob Jones, Research Lab</p></div>
        <section class="ltx_section">
          <h2>Introduction</h2>
          <p>We introduce an efficient bilingual alignment method for structured web documents.</p>
          <div class="ltx_listing"><p>def train_step(batch): return loss</p></div>
        </section>
        <section class="ltx_bibliography">
          <p>Smith et al. Neural Machine Translation at Scale, 2024.</p>
        </section>
      </main>
    `);

    const result = scanDocument(doc, 'page', [], 'https://arxiv.org/html/2401.00001v1');
    expect(result.candidates.map((item) => item.text)).toEqual([
      'Introduction',
      'We introduce an efficient bilingual alignment method for structured web documents.',
    ]);
  });

  it('translates Discord channel messages while skipping channel sidebar and usernames', () => {
    const doc = createDoc(`
      <div class="app">
        <div class="sidebar">
          <p>Server channel navigation text that should stay untranslated.</p>
        </div>
        <ol>
          <li id="chat-messages-1">
            <span class="username-123">Alice</span>
            <div id="message-content-1">Can we ship the updated translation filters today?</div>
          </li>
        </ol>
      </div>
    `);

    const result = scanDocument(doc, 'page', [], 'https://discord.com/channels/100/200');
    expect(result.candidates.map((item) => item.text)).toEqual([
      'Can we ship the updated translation filters today?',
    ]);
  });

  it('filters non-prose chrome, timestamps, formulas, code blocks, and short table cells on general pages', () => {
    const doc = createDoc(`
      <main>
        <article>
          <h1>Understanding Incremental Rendering</h1>
          <p>Incremental rendering splits heavy updates across frames for smooth interaction.</p>
          <time>2 weeks ago</time>
          <relative-time>32 minutes ago</relative-time>
          <div class="katex">E = mc^2 is rendered as math formula</div>
          <div class="prism-code">const message = "highlighted code block text";</div>
          <div class="Counter">132</div>
          <div class="meta">5 min read</div>
          <div class="meta">support@example.com</div>
          <div class="meta">v3.12.0</div>
          <h2>Releases 132</h2>
          <aside class="note">
            <p>Callout notes inside articles remain eligible for translation.</p>
          </aside>
          <table>
            <tbody>
              <tr>
                <td>HTTP_OK</td>
                <td>12,000 tokens</td>
                <td>fix(sub): align the info page and bot links with the device limit</td>
                <td>Full sentence describing why this configuration option improves stability.</td>
              </tr>
            </tbody>
          </table>
        </article>
        <aside>
          <h2>Related Links</h2>
          <p>Sidebar promotional text should not be translated by default.</p>
        </aside>
        <div class="standalone-prose">This standalone block has enough words to qualify as readable prose.</div>
        <div class="short-badge">Beta Preview</div>
      </main>
    `);

    const result = scanDocument(doc, 'page', [], 'https://example.com/articles/rendering');
    const texts = result.candidates.map((item) => item.text);

    expect(texts).toEqual([
      'Understanding Incremental Rendering',
      'Incremental rendering splits heavy updates across frames for smooth interaction.',
      'Callout notes inside articles remain eligible for translation.',
      'Full sentence describing why this configuration option improves stability.',
      'This standalone block has enough words to qualify as readable prose.',
    ]);
  });

  it('validates all categorized JSON rules for uniqueness, path formats, and selector syntax', () => {
    const doc = createDoc('');
    const categories = Object.keys(PAGE_RULE_GROUPS) as Array<keyof typeof PAGE_RULE_GROUPS>;
    expect(categories).toEqual([
      'webapps',
      'developer',
      'academic',
      'social',
      'media',
      'frameworks',
    ]);
    for (const category of categories) {
      expect(PAGE_RULE_GROUPS[category].length).toBeGreaterThan(0);
    }
    expect(BUILTIN_PAGE_RULES.length).toBe(60);

    const seenIds = new Set<string>();
    for (const rule of BUILTIN_PAGE_RULES) {
      expect(rule.id.trim().length).toBeGreaterThan(0);
      expect(seenIds.has(rule.id)).toBe(false);
      seenIds.add(rule.id);

      const totalMatchers = (rule.hosts?.length ?? 0) + (rule.detectSelectors?.length ?? 0);
      expect(totalMatchers).toBeGreaterThan(0);
      for (const host of rule.hosts ?? []) {
        expect(host).toMatch(/^[^\s]+$/);
      }

      for (const prefix of rule.pathPrefixes ?? []) {
        expect(prefix.startsWith('/')).toBe(true);
      }
      for (const excluded of rule.excludePaths ?? []) {
        expect(excluded.startsWith('/')).toBe(true);
      }

      const totalRuleClauses =
        (rule.selectors?.length ?? 0) +
        (rule.excludeSelectors?.length ?? 0) +
        (rule.excludePaths?.length ?? 0) +
        (rule.skipPage ? 1 : 0);
      expect(totalRuleClauses).toBeGreaterThan(0);

      for (const sel of [
        ...(rule.detectSelectors ?? []),
        ...(rule.selectors ?? []),
        ...(rule.excludeSelectors ?? []),
      ]) {
        expect(() => doc.querySelector(sel)).not.toThrow();
      }
    }
  });

  it('matches excludePaths wildcards accurately without false positives on sibling paths', () => {
    const gh = matchBuiltinPageRule('https://github.com/org/repo')!;
    expect(isExcludedRulePath(gh, 'https://github.com/org/repo/settings')).toBe(true);
    expect(isExcludedRulePath(gh, 'https://github.com/org/repo/settings/actions')).toBe(true);
    expect(isExcludedRulePath(gh, 'https://github.com/org/repo/settings-guide')).toBe(false);
    expect(isExcludedRulePath(gh, 'https://github.com/pricing')).toBe(true);
    expect(isExcludedRulePath(gh, 'https://github.com/pricing/calculator')).toBe(true);

    const reddit = matchBuiltinPageRule('https://www.reddit.com/r/typescript/')!;
    expect(isExcludedRulePath(reddit, 'https://www.reddit.com/r/typescript/wiki/index')).toBe(true);
    expect(isExcludedRulePath(reddit, 'https://www.reddit.com/r/typescript/comments/1')).toBe(
      false,
    );

    const hn = matchBuiltinPageRule('https://news.ycombinator.com/news')!;
    expect(isExcludedRulePath(hn, 'https://news.ycombinator.com/submit')).toBe(true);
    expect(isExcludedRulePath(hn, 'https://news.ycombinator.com/newsfaq.html')).toBe(true);
    expect(isExcludedRulePath(hn, 'https://news.ycombinator.com/submit-guide')).toBe(false);
  });

  it('detects documentation and community frameworks by DOM features on custom domains', () => {
    const vpDoc = createDoc(`
      <div id="VPContent">
        <aside class="VPSidebar"><p>Sidebar link description that stays untranslated.</p></aside>
        <div class="VPDoc">
          <div class="VPDocAside"><p>Outline link text stays untranslated.</p></div>
          <main>
            <h1>Getting Started with Custom Docs</h1>
            <p>Install the CLI and configure your project workspace in minutes.</p>
            <div class="language-ts"><p>const app = defineConfig({ port: 3000 });</p></div>
          </main>
        </div>
      </div>
    `);
    const vpResult = scanDocument(vpDoc, 'page', [], 'https://docs.example.dev/guide/intro');
    expect(vpResult.candidates.map((item) => item.text)).toEqual([
      'Getting Started with Custom Docs',
      'Install the CLI and configure your project workspace in minutes.',
    ]);

    const discourseDoc = createDoc(`
      <div id="main-outlet">
        <div id="topic-title"><h1>How to tune batch size for local translation</h1></div>
        <div class="topic-meta-data"><p>Posted by Alice earlier today</p></div>
        <div class="topic-body">
          <div class="cooked">
            <p>Smaller batches keep UI latency low on long forum threads.</p>
            <pre><p>maxBatchSegments = 12</p></pre>
          </div>
        </div>
      </div>
    `);
    const meta = discourseDoc.createElement('meta');
    meta.name = 'generator';
    meta.content = 'Discourse 3.3.0';
    discourseDoc.head.appendChild(meta);

    const discourseResult = scanDocument(
      discourseDoc,
      'page',
      [],
      'https://community.example.org/t/batch-size/42',
    );
    expect(discourseResult.candidates.map((item) => item.text)).toEqual([
      'How to tune batch size for local translation',
      'Smaller batches keep UI latency low on long forum threads.',
    ]);
  });

  it('skips API keys, hashes, and bare shell commands while keeping natural prose', () => {
    const doc = createDoc(`
      <main>
        <p>sk-proj-1234567890abcdef123456</p>
        <p>ghp_1234567890abcdefghij12345</p>
        <p>eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U</p>
        <p>550e8400-e29b-41d4-a716-446655440000</p>
        <p>e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855</p>
        <p>pnpm install --frozen-lockfile</p>
        <p>curl -fsSL https://example.com/install.sh</p>
        <p>$ go test ./...</p>
        <p>Go to the settings panel to review your configuration.</p>
        <p>Git makes branching and merging fast across distributed teams.</p>
      </main>
    `);

    const result = scanDocument(doc, 'page', [], 'https://example.com/docs/setup');
    expect(result.candidates.map((item) => item.text)).toEqual([
      'Go to the settings panel to review your configuration.',
      'Git makes branching and merging fast across distributed teams.',
    ]);
  });

  it('protects web apps, editor paths, and root translate="no" pages while translating docs/blog pages', () => {
    const htmlNoTrans = createDoc('<main><p>Normal paragraph inside protected html.</p></main>');
    htmlNoTrans.documentElement.setAttribute('translate', 'no');
    expect(scanDocument(htmlNoTrans, 'page', [], 'https://example.com/app').candidates).toEqual([]);

    const bodyNoTrans = createDoc('<main><p>Normal paragraph inside protected body.</p></main>');
    bodyNoTrans.body.classList.add('notranslate');
    expect(scanDocument(bodyNoTrans, 'page', [], 'https://example.com/app').candidates).toEqual([]);

    const gdocs = createDoc('<main><p>Document canvas paragraph.</p></main>');
    expect(
      scanDocument(gdocs, 'page', [], 'https://docs.google.com/document/d/123/edit').candidates,
    ).toEqual([]);

    const figmaDesign = createDoc('<main><p>Layer panel label inside canvas.</p></main>');
    expect(
      scanDocument(figmaDesign, 'page', [], 'https://www.figma.com/design/abc/Spec').candidates,
    ).toEqual([]);

    const monacoIde = createDoc(
      '<div class="monaco-workbench"><main><p>Workspace status line.</p></main></div>',
    );
    expect(scanDocument(monacoIde, 'page', [], 'https://ide.example.com/').candidates).toEqual([]);

    const figmaBlog = createDoc(
      '<main><p>How our design systems team scales token architecture across products.</p></main>',
    );
    expect(
      scanDocument(
        figmaBlog,
        'page',
        [],
        'https://www.figma.com/blog/design-systems',
      ).candidates.map((item) => item.text),
    ).toEqual(['How our design systems team scales token architecture across products.']);

    const overleafLearn = createDoc(
      '<main><p>Learn how to align multi-column tables cleanly in LaTeX documents.</p></main>',
    );
    expect(
      scanDocument(
        overleafLearn,
        'page',
        [],
        'https://www.overleaf.com/learn/latex/Tables',
      ).candidates.map((item) => item.text),
    ).toEqual(['Learn how to align multi-column tables cleanly in LaTeX documents.']);
  });

  it('lifts and restores parent card -webkit-line-clamp styles around translated children', () => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `
      <div id="card" style="display:-webkit-box;-webkit-line-clamp:2;overflow:hidden;max-height:3em">
        <p id="card-title">Bilingual card headline that wraps to multiple lines</p>
      </div>
    `;
    document.body.appendChild(wrapper);
    try {
      const card = document.getElementById('card') as HTMLElement;
      const title = document.getElementById('card-title') as HTMLElement;
      const trans = document.createElement('span');
      trans.setAttribute('data-lexhalo-node', 'translation');
      trans.textContent = '支持换行展示的双语卡片标题';
      title.appendChild(trans);

      fitHost(title);
      expect(card.getAttribute('data-lexhalo-layout')).toBe('clamp');
      expect(card.style.getPropertyValue('-webkit-line-clamp')).toBe('unset');
      expect(card.style.getPropertyValue('max-height')).toBe('none');
      expect(card.style.getPropertyValue('overflow')).toBe('visible');

      trans.remove();
      releaseHost(title);
      expect(card.getAttribute('data-lexhalo-layout')).toBeNull();
      expect(card.style.getPropertyValue('-webkit-line-clamp')).toBe('2');
      expect(card.style.getPropertyValue('max-height')).toBe('3em');
      expect(card.style.getPropertyValue('overflow')).toBe('hidden');
    } finally {
      wrapper.remove();
    }
  });
});
