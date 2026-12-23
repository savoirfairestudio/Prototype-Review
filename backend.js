/* Sign-in, saved data and private files, all through Supabase.
   index.html talks to this through Backend.db (collections of plain objects) and Backend.assets (files). */
const Backend = (() => {
  const $ = id => document.getElementById(id);
  const sb = supabase.createClient(CONFIG.url, CONFIG.key, { auth: { flowType: 'implicit' } });
  const B = { sb, user: null, name: '', email: '', isTeam: false, team: [] };
  const check = ({ data, error }) => { if (error) throw error; return data };

  // Every row the signed-in person may see. The database filters; this only pages through.
  const all = async (table, cols = '*') => {
    const out = [];
    for (let i = 0; ; i += 1000) {
      const rows = check(await sb.from(table).select(cols).order(table === 'triage' ? 'comment_id' : 'id').range(i, i + 999));
      out.push(...rows);
      if (rows.length < 1000) return out;
    }
  };
  const rowsOf = {}; // last known rows, by collection
  const load = {
    projects: async () => Object.fromEntries((await all('projects')).map(r => [r.id, { name: r.name, at: Date.parse(r.created_at) }])),
    pages: async () => Object.fromEntries((await all('pages')).map(r => [r.id, { ...r.data, project: r.project_id }])),
    versions: async () => Object.fromEntries((await all('versions')).map(r => [r.id, { ...r.data, page: r.page_id, project: r.project_id }])),
    comments: async () => {
      const [rows, tri] = await Promise.all([all('comments'), B.isTeam ? all('triage') : []]);
      const t = Object.fromEntries(tri.map(r => [r.comment_id, r]));
      return Object.fromEntries(rows.map(r => [r.id, {
        ...r.data, page: r.page_id || '', project: r.project_id, uid: r.author, author: r.author_name, team: r.author_team,
        at: Date.parse(r.created_at), done: r.closed, topic: r.topic || '', status: t[r.id]?.status || (r.closed ? 'done' : 'todo'), who: t[r.id]?.who || []
      }]));
    },
    replies: async () => Object.fromEntries((await all('replies')).map(r => [r.id, {
      c: r.comment_id, text: String(r.data.text || ''), uid: r.author, by: r.author_name, team: r.author_team, at: Date.parse(r.created_at)
    }]))
  };
  const snap = c => ({ docs: Object.entries(rowsOf[c].rows).map(([id, d]) => ({ id, exists: true, data: () => d })) });
  const subs = {}, timers = {}, turn = {};
  const refresh = async c => {
    const n = turn[c] = (turn[c] || 0) + 1, rows = await load[c]();
    if (n === turn[c]) rowsOf[c] = { rows, at: Date.now() };
    return snap(c);
  };
  const later = c => {
    clearTimeout(timers[c]);
    timers[c] = setTimeout(async () => { try { const s = await refresh(c); (subs[c] || []).forEach(f => f.next(s)) } catch (e) { console.warn(c, e) } }, 250);
  };

  const pick = (o, drop) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !drop.includes(k) && v !== undefined));
  const OUTSIDE = ['page', 'project', 'uid', 'author', 'team', 'at', 'done', 'status', 'who', 'topic'];
  const save = {
    projects: async (id, d) => check(await sb.from('projects').upsert({ id, name: d.name })),
    pages: async (id, d) => check(await sb.from('pages').upsert({ id, project_id: d.project, data: pick(d, ['project']) })),
    versions: async (id, d) => check(await sb.from('versions').upsert({ id, project_id: d.project, page_id: d.page, data: pick(d, ['project', 'page']) })),
    comments: async (id, d) => {
      const old = rowsOf.comments?.rows[id];
      if (d.shot && d.shot.startsWith('data:')) {
        const b = await (await fetch(d.shot)).blob();
        d = { ...d, shot: (await B.assets.upload(b, { type: 'image/jpeg', project: d.project })).id };
      }
      const data = pick(d, OUTSIDE);
      if (!old) check(await sb.from('comments').insert({ id, project_id: d.project, page_id: d.page || null, topic: d.topic || null, data }));
      else {
        const row = {};
        if (JSON.stringify(data) !== JSON.stringify(pick(old, OUTSIDE))) row.data = data;
        if ((d.topic || '') !== (old.topic || '')) row.topic = d.topic || null;
        if (Object.keys(row).length && !check(await sb.from('comments').update(row).eq('id', id).select('id')).length) throw new Error('not yours to edit');
      }
      if (B.isTeam && (old ? d.status !== old.status || JSON.stringify(d.who) !== JSON.stringify(old.who) : d.status !== 'todo' || d.who?.length))
        check(await sb.from('triage').upsert({ comment_id: id, project_id: d.project, status: d.status || 'todo', who: d.who || [] }));
      if (rowsOf.comments) rowsOf.comments.rows[id] = { ...d, uid: d.uid || B.user.id };
    },
    replies: async (id, d) => check(await sb.from('replies').insert({ id, project_id: d.project, comment_id: d.c, data: { text: d.text } }))
  };
  B.db = {
    collection: c => ({
      get: async () => rowsOf[c] && Date.now() - rowsOf[c].at < 3000 ? snap(c) : refresh(c),
      onSnapshot(next, error) {
        (subs[c] ??= []).push({ next });
        this.get().then(next, error);
      }
    }),
    doc: p => {
      const [c, id] = p.split('/');
      return {
        get: async () => {
          if (c !== 'versions') throw new Error('unused');
          const r = check(await sb.from('versions').select('*').eq('id', id).maybeSingle());
          return { exists: !!r, data: () => ({ ...r.data, page: r.page_id, project: r.project_id }) };
        },
        set: async d => { try { await save[c](id, d) } finally { later(c) } },
        delete: async () => {
          try {
            if (!check(await sb.from(c).delete().eq('id', id).select('id')).length && rowsOf[c]?.rows[id]) throw new Error('not allowed');
          } finally { later(c) }
        }
      };
    }
  };

  // Private files. Names never repeat, so a file that was fetched once is kept in this browser and not downloaded again.
  const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'application/json': 'json' };
  const bucket = sb.storage.from('files'), have = new Map(), key = id => new URL('cached/' + id, location.href).href;
  B.file = id => {
    if (!have.has(id)) {
      const p = (async () => {
        const store = await caches?.open('review-files').catch(() => null), hit = await store?.match(key(id));
        if (hit) return hit.blob();
        const b = check(await bucket.download(id));
        store?.put(key(id), new Response(b, { headers: { 'Content-Type': b.type || 'application/octet-stream' } })).catch(() => {});
        return b;
      })();
      have.set(id, p);
      p.catch(() => have.delete(id));
    }
    return have.get(id);
  };
  const urls = new Map();
  B.show = async (img, id) => { try { if (!urls.has(id)) urls.set(id, URL.createObjectURL(await B.file(id))); img.src = urls.get(id) } catch { img.alt = 'This image couldn\'t be loaded'; img.dispatchEvent(new Event('error')) } };
  B.assets = {
    async upload(blob, { type, project, kind = 'c', name }) {
      const id = project + '/' + kind + '/' + (name || crypto.randomUUID() + '.' + (EXT[type] || 'bin'));
      check(await bucket.upload(id, blob, { contentType: type, cacheControl: '31536000', upsert: false }));
      have.set(id, Promise.resolve(blob));
      return { id };
    },
    async remove(ids) {
      const store = await caches?.open('review-files').catch(() => null);
      ids.forEach(id => { have.delete(id); urls.delete(id); store?.delete(key(id)) });
      for (let i = 0; i < ids.length; i += 500) check(await bucket.remove(ids.slice(i, i + 500)));
    },
    async delete(id) { return this.remove([id]) },
    async wipe(project) {
      for (const k of ['v', 'c']) for (;;) {
        const l = check(await bucket.list(project + '/' + k, { limit: 1000 }));
        if (!l.length) break;
        await this.remove(l.map(f => project + '/' + k + '/' + f.name));
        if (l.length < 1000) break;
      }
    }
  };

  // Sharing
  B.members = async p => check(await sb.from('members').select('email').eq('project_id', p).order('email')).map(r => r.email);
  B.invite = async (p, email) => { const { error } = await sb.from('members').insert({ project_id: p, email }); if (error && error.code !== '23505') throw error };
  B.uninvite = async (p, email) => check(await sb.from('members').delete().eq('project_id', p).eq('email', email));
  B.loadTeam = async () => B.team = B.isTeam ? check(await sb.from('team').select('email,name').order('email')) : [];
  B.addTeam = async email => { const { error } = await sb.from('team').insert({ email }); if (error && error.code !== '23505') throw error; await B.loadTeam() };
  B.dropTeam = async email => { check(await sb.from('team').delete().eq('email', email)); await B.loadTeam() };
  B.rename = async name => {
    check(await sb.auth.updateUser({ data: { display_name: name } }));
    B.name = name;
    if (B.isTeam) { check(await sb.from('team').update({ name }).eq('email', B.email)); await B.loadTeam() }
  };
  B.signOut = async () => { await caches?.delete('review-files').catch(() => {}); await sb.auth.signOut({ scope: 'local' }); location.replace(location.pathname) };

  // Signing in
  const home = location.origin + location.pathname, note = (t, bad) => { $('gmsg').textContent = t; $('gmsg').className = bad ? 'bad' : ''; $('gmsg').hidden = !t };
  const h = new URLSearchParams(location.hash.slice(1));
  if (/^#[cp]-/.test(location.hash)) localStorage.setItem('review-next', location.hash);
  if (h.get('error_description')) { note(h.get('error_description') + '. Please try again.', true); history.replaceState(null, '', home) }
  $('google').onclick = async () => { const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: home } }); if (error) note('Google sign-in isn\'t available right now. Use the email link instead.', true) };
  $('mailf').onsubmit = async e => {
    e.preventDefault();
    const email = $('mail').value.trim(), b = $('mailb');
    b.disabled = true; note('Sending…');
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: home } });
    b.disabled = false;
    if (error) note(error.status === 429 ? 'Too many tries. Wait a few minutes, then try again.' : 'The link couldn\'t be sent. Check the address, or ask the person who invited you.', true);
    else note('Check ' + email + ' for your sign-in link. You can close this tab.');
  };
  let begun = false;
  const begin = async session => {
    if (begun) return;
    begun = true;
    try {
      const u = B.user = session.user, m = u.user_metadata || {};
      B.email = (u.email || '').toLowerCase();
      B.name = (m.display_name || m.full_name || m.name || B.email.split('@')[0]).trim().slice(0, 60);
      B.isTeam = check(await sb.rpc('whoami'));
      if (B.isTeam) { await B.loadTeam(); const t = B.team.find(t => t.email === B.email); if (t && !t.name) B.rename(B.name).catch(() => {}) }
      const next = localStorage.getItem('review-next');
      localStorage.removeItem('review-next');
      if (next && !/^#[cp]-/.test(location.hash)) history.replaceState(null, '', home + next);
      const ch = sb.channel('changes'), of = { triage: 'comments' };
      for (const t of ['projects', 'pages', 'comments', 'replies', ...(B.isTeam ? ['triage'] : [])]) ch.on('postgres_changes', { event: '*', schema: 'public', table: t }, () => later(of[t] || t));
      ch.subscribe();
      let left = 0;
      addEventListener('visibilitychange', () => { if (document.hidden) left = Date.now(); else if (Date.now() - left > 60000) Object.keys(subs).forEach(later) });
      document.body.classList.toggle('client', !B.isTeam);
      $('gate').hidden = true;
      B.start();
    } catch (e) { begun = false; console.error(e); $('gate').hidden = false; note('The platform couldn\'t load. Check your connection and reload the page.', true) }
  };
  B.go = start => {
    B.start = start;
    sb.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' && begun) return location.replace(location.pathname);
      if (session) setTimeout(() => begin(session)); else if (!begun) $('gate').hidden = false;
    });
  };
  return B;
})();
