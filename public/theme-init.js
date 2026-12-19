// Apply the saved theme before React loads so dark mode doesn't flash light.
// Key matches THEME_STORAGE_KEY. A separate file (not inline in index.html) so
// the Content-Security-Policy in vercel.json can forbid inline scripts.
try { if (localStorage.getItem('vroi.theme') === 'dark') document.documentElement.classList.add('dark'); } catch (e) {}
