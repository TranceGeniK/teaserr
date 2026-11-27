'use strict';
// Shared by every page, loaded first.

const $ = (id) => document.getElementById(id);

// The pages' transition (style.css), for a view swapped within a page. `look` names
// another one: 'crt' for starting to watch.
function swapView(change, look = null) {
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return change();
  const cls = look && `vt-${look}`;
  if (cls) document.documentElement.classList.add(cls);
  // Cut short (another transition, the page arriving or leaving): the change still happens.
  const t = document.startViewTransition(change);
  t.ready.catch(() => {});
  t.finished.catch(() => {}).finally(() => { if (cls) document.documentElement.classList.remove(cls); });
}

// To the sign-in page, and back to this page as it is now afterwards.
function goSignIn() {
  const here = `./${location.pathname.split('/').pop()}${location.search}${location.hash}`;
  location.href = `signin.html?next=${encodeURIComponent(here)}`;
}

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.signin) {
    goSignIn();
    return new Promise(() => {}); // the page is going away: callers wait instead of showing an error
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, setup: data.setup, setupCode: data.setupCode });
  return data;
}
