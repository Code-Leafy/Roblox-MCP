(function () {
  const root = document.documentElement;

  function preferredTheme() {
    const q = new URLSearchParams(location.search).get('theme');
    if (q === 'light' || q === 'dark') return q;
    const d = root.getAttribute('data-default-theme');
    if (d === 'light' || d === 'dark') return d;
    try {
      const s = localStorage.getItem('gh-preview-theme');
      if (s === 'light' || s === 'dark') return s;
    } catch (_) {}
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function applyTheme(theme) {
    root.setAttribute('data-theme', theme);
    const btn = document.getElementById('gh-theme-btn');
    if (btn) {
      btn.textContent = theme === 'dark' ? 'Light' : 'Dark';
      btn.setAttribute('aria-label', 'Switch GitHub theme to ' + (theme === 'dark' ? 'light' : 'dark'));
    }
  }

  applyTheme(preferredTheme());

  const btn = document.getElementById('gh-theme-btn');
  if (btn) {
    btn.addEventListener('click', () => {
      const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try { localStorage.setItem('gh-preview-theme', next); } catch (_) {}
    });
  }

  // Heading slugs + anchor links (GitHub style)
  const body = document.querySelector('.markdown-body');
  if (body) {
    const used = new Map();
    const slug = (t) => t.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
    body.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((h) => {
      let id = h.id || slug(h.textContent);
      if (!id) id = 'section';
      const n = used.get(id) || 0;
      used.set(id, n + 1);
      if (n) id = id + '-' + n;
      h.id = id;
      const a = document.createElement('a');
      a.className = 'anchor';
      a.href = '#' + id;
      a.setAttribute('aria-hidden', 'true');
      a.textContent = '#';
      h.appendChild(a);
    });

    // Outline sidebar
    const outline = document.getElementById('outline');
    if (outline) {
      const heads = Array.from(body.querySelectorAll('h2, h3'));
      outline.innerHTML = heads.map((h) => {
        const lvl = h.tagName === 'H2' ? 'lvl2' : 'lvl3';
        return '<a class="' + lvl + '" href="#' + h.id + '">' + h.textContent.replace(/#$/, '').trim() + '</a>';
      }).join('');
    }

    // Copy buttons on every code block (GitHub shows one on hover)
    body.querySelectorAll('pre').forEach((pre) => {
      const b = document.createElement('button');
      b.className = 'copy-md';
      b.type = 'button';
      b.textContent = 'Copy';
      b.addEventListener('click', async () => {
        const text = (pre.querySelector('code') || pre).innerText;
        let ok = false;
        try { await navigator.clipboard.writeText(text); ok = true; } catch (_) {
          try {
            const ta = document.createElement('textarea');
            ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.select(); ok = document.execCommand('copy'); ta.remove();
          } catch (_) {}
        }
        b.textContent = ok ? 'Copied!' : 'Failed';
        b.classList.add('copied');
        setTimeout(() => { b.textContent = 'Copy'; b.classList.remove('copied'); }, 1400);
      });
      pre.appendChild(b);
    });
  }
})();
