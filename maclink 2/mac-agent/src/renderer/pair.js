'use strict';
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('msg');
  msg.textContent = 'Pairing…';
  const r = await window.agent.pair(document.getElementById('url').value, document.getElementById('code').value, document.getElementById('name').value);
  msg.textContent = r.ok ? 'Paired! You can close this window.' : r.error;
  if (r.ok) setTimeout(() => window.close(), 1200);
});
