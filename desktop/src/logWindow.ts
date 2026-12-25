import { BrowserWindow, nativeTheme } from 'electron';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 应用内查看日志：不依赖 Explorer/记事本，安全软件拦 openPath 时也能看。
 * 内容为打开时的快照，重新点菜单即可刷新。
 * 视觉沿用应用 A 方案（亮/暗令牌、48px 顶栏、品牌 M 标、中性细线 + 青绿强调），
 * 浅/深色跟随 nativeTheme（media query 会随 themeSource 变化）。
 */
export function showLogWindow(text: string, title: string, parent?: BrowserWindow | null): void {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg:#f4f6f5; --bg-elev:#ffffff; --bar:#ffffff;
    --fg:#15201d; --fg-dim:#52615d; --fg-faint:#7b8a86;
    --border:#e0e7e4; --accent:#0b8a68; --accent-soft:rgba(11,138,104,.12);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg:#0a0f0e; --bg-elev:#111816; --bar:#0d1413;
      --fg:#e9f0ee; --fg-dim:#9fb0ac; --fg-faint:#6d7e7a;
      --border:rgba(255,255,255,.075); --accent:#34d399; --accent-soft:rgba(52,211,153,.14);
    }
  }
  * { box-sizing: border-box; }
  html, body { min-height: 100%; }
  body { margin:0; background:var(--bg); color:var(--fg); font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif; }
  .bar {
    position:sticky; top:0; z-index:2;
    display:flex; align-items:center; gap:10px;
    height:48px; padding:0 14px 0 16px;
    background:var(--bar); border-bottom:1px solid var(--border);
  }
  .brand {
    flex:0 0 auto; width:22px; height:22px; border-radius:7px;
    display:inline-flex; align-items:center; justify-content:center;
    background:linear-gradient(135deg,#2fd0a2,#0b8a68);
    color:#04110d; font:700 13px/1 "Segoe UI",sans-serif; letter-spacing:-.02em;
  }
  .ttl { flex:0 0 auto; font-size:13px; font-weight:600; letter-spacing:-.01em; }
  .sub { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--fg-faint); font-size:11.5px; }
  .actions { flex:0 0 auto; display:flex; gap:6px; }
  button {
    height:28px; padding:0 10px;
    display:inline-flex; align-items:center; gap:5px;
    border:1px solid var(--border); border-radius:7px;
    background:transparent; color:var(--fg-dim);
    font:500 11.5px/1 "Segoe UI","Microsoft YaHei",sans-serif;
    cursor:pointer; transition: background .12s ease, color .12s ease, border-color .12s ease;
  }
  button:hover { background:var(--bg-elev); color:var(--fg); border-color:color-mix(in srgb, var(--accent) 40%, var(--border)); }
  button:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }
  button.primary { color:var(--accent); border-color:color-mix(in srgb, var(--accent) 40%, var(--border)); background:var(--accent-soft); }
  main { padding:14px 18px 26px; }
  pre {
    margin:0; white-space:pre-wrap; word-break:break-all;
    font:12px/1.65 "JetBrains Mono",Consolas,"Cascadia Mono",monospace;
    color:var(--fg);
  }
</style></head><body>
<header class="bar">
  <span class="brand" aria-hidden="true">M</span>
  <span class="ttl">mewcode 日志</span>
  <span class="sub">${escapeHtml(title)} · 快照于打开时，重新点“查看日志”刷新</span>
  <span class="actions"><button id="copy" class="primary" type="button">复制全部</button></span>
</header>
<main><pre id="log">${escapeHtml(text || '(日志为空)')}</pre></main>
<script>
  const btn = document.getElementById('copy');
  const pre = document.getElementById('log');
  btn.addEventListener('click', async () => {
    const text = pre.textContent || '';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch {}
      ta.remove();
    }
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = '复制全部'; }, 1600);
  });
  window.scrollTo(0, document.body.scrollHeight);
</script>
</body></html>`;
  const win = new BrowserWindow({
    width: 1000,
    height: 660,
    title: 'mewcode 日志',
    parent: parent ?? undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0f0e' : '#f4f6f5',
    webPreferences: { sandbox: true },
  });
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  // 日志窗口不挂应用菜单（父窗口的“文件/视图/后端/帮助”不应出现在这里）。
  win.removeMenu();
}
