/* ehh cloud layer: real email/phone OTP auth, database sync, media storage.
   Loads after the main script and replaces its local-only functions.
   If config.js is empty the app still runs in local demo mode. */
(function () {
  const CFG = window.EHH_CONFIG || {};
  if (!CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY) { console.warn('[ehh] Supabase not configured: local demo mode'); return; }

  const $ = id => document.getElementById(id);
  const loadScript = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
  const origSave = window.saveState, origLogout = window.logout;
  const server = { post: new Set(), loop: new Set() };
  const synced = { groups: {} };
  let nameById = {}, chan = null, serverBlocks = new Set(), adminFlag = false;
  let sb, me = null, pending = null, resetUser = null, pushing = false, pushAgain = false, timer = null, poll = null;

  const localSave = () => origSave();
  const phoneE164 = raw => { const p = String(raw).replace(/[\s()-]/g, ''); return p.startsWith('+') ? p : (/^\d{10}$/.test(p) ? CFG.DEFAULT_COUNTRY_CODE + p : '+' + p); };
  const fn = (action, body) => sb.functions.invoke('auth-helper', { body: Object.assign({ action }, body) });

  // ---------- media: data URLs -> Storage ----------
  async function toUrl(v) {
    if (typeof v !== 'string' || !v.startsWith('data:')) return v;
    try {
      const blob = await (await fetch(v)).blob();
      const ext = (blob.type.split('/')[1] || 'bin').split('+')[0];
      const path = `${me.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const up = await sb.storage.from('media').upload(path, blob, { contentType: blob.type });
      if (up.error) throw up.error;
      return sb.storage.from('media').getPublicUrl(path).data.publicUrl;
    } catch (e) { console.warn('[ehh] upload failed', e); return v; }
  }

  // ---------- sanitize data written by other users (anyone with the public API key can store arbitrary JSON) ----------
  const URLKEYS = ['media', 'pic', 'image', 'profilePic', 'bannerPic', 'cover'];
  const safeUrl = v => { v = String(v || ''); return (/^https:\/\/[^\s"'<>()\\`]+$/.test(v) || /^data:(image|video)\/[\w.+-]+;base64,[A-Za-z0-9+\/=]+$/.test(v)) ? v : ''; };
  function scrub(o) {
    if (Array.isArray(o)) return o.map(scrub);
    if (!o || typeof o !== 'object') return o;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (URLKEYS.includes(k)) o[k] = safeUrl(v);
      else if (k === 'realm') o[k] = String(v).replace(/[^\w &\/.+-]/g, '').slice(0, 40);
      else if (k === 'theme') o[k] = String(v).replace(/[^\w #(),.%\s-]/g, '').slice(0, 200);
      else if (k === 'role') o[k] = ['owner', 'admin', 'mod', 'member'].includes(v) ? v : 'member';
      else if (k === 'mediaType') o[k] = ['image', 'video', 'text'].includes(v) ? v : 'text';
      else o[k] = scrub(v);
    }
    return o;
  }

  // ---------- chat helpers ----------
  function place(r) {
    const m = Object.assign({}, scrub(r.data), { id: r.id, time: Date.parse(r.created_at) });
    const who = nameById[r.sender_id] || 'deleted';
    if (r.channel === 'global') { m.user = who; state.globalMessages.push(m); }
    else if (r.channel.startsWith('dm:')) { m.from = who; const k = r.channel.slice(3); (state.directMessages[k] = state.directMessages[k] || []).push(m); }
    else if (r.channel.startsWith('group:')) { const g = state.groups.find(x => x.id === r.channel.slice(6)); if (g) { m.user = who; (g.messages = g.messages || []).push(m); } }
  }
  function onMsg(r) {
    if (!me || r.sender_id === me.id) return;
    if (!nameById[r.sender_id]) return refresh();
    place(r);
    if (!$('dashboard-screen').classList.contains('active')) return;
    try {
      renderGlobalHive();
      if (state.activeChatPartner) renderDmThread();
      if (state.activeGroupId) renderGroupChatStream();
      if (r.channel.startsWith('dm:')) showToast('💬 New message from @' + nameById[r.sender_id], 'info');
    } catch (e) {}
  }

  // ---------- load everything from the database ----------
  async function hydrate() {
    const [pr, po, gr, ms, bk] = await Promise.all([
      sb.from('profiles').select('id,username,data,created_at').limit(2000),
      sb.from('posts').select('id,author_id,kind,data,created_at').order('created_at', { ascending: false }).limit(500),
      sb.from('groups').select('id,data'),
      sb.from('messages').select('id,channel,sender_id,data,created_at').order('created_at', { ascending: false }).limit(1500),
      sb.from('blocks').select('blocked')
    ]);
    if (pr.error || po.error || gr.error || ms.error) { showToast('Could not load data. Check your connection.', 'error'); return false; }
    const names = {}, users = {};
    pr.data.filter(p => /^[A-Za-z0-9_]{3,20}$/.test(p.username)).forEach(p => {
      names[p.id] = p.username;
      users[p.username] = Object.assign(createDefaultUser(p.username), scrub(p.data || {}), { password: '', email: '', phone: '', joinedAt: Date.parse(p.created_at), followers: [] });
      if (p.id === me.id) state.currentUser = p.username;
    });
    Object.entries(users).forEach(([n, u]) => (u.following || []).forEach(t => { if (users[t]) users[t].followers.push(n); }));
    const conv = r => Object.assign({}, scrub(r.data), { id: r.id, author: names[r.author_id] || 'deleted', time: Date.parse(r.created_at) });
    state.users = users;
    state.posts = po.data.filter(r => r.kind === 'post').map(conv).reverse();
    state.loops = po.data.filter(r => r.kind === 'loop').map(conv).reverse();
    server.post = new Set(state.posts.filter(p => p.author === state.currentUser).map(p => p.id));
    server.loop = new Set(state.loops.filter(p => p.author === state.currentUser).map(p => p.id));
    nameById = names;
    state.blockedUsers = (bk.data || []).map(r => r.blocked);
    serverBlocks = new Set(state.blockedUsers);
    state.stories = po.data.filter(r => r.kind === 'story' && Date.parse(r.created_at) > Date.now() - 864e5)
      .map(r => Object.assign({ views: [], likes: [] }, scrub(r.data), { id: r.id, user: names[r.author_id] || 'deleted', time: Date.parse(r.created_at) })).reverse();
    state.groups = gr.data.map(r => Object.assign({}, scrub(r.data), { id: r.id, messages: [] }));
    synced.groups = {}; gr.data.forEach(r => { synced.groups[r.id] = JSON.stringify(r.data); });
    state.globalMessages = []; state.directMessages = {};
    ms.data.slice().reverse().forEach(place);
    return true;
  }

  // ---------- save my changes to the database ----------
  function schedulePush() { if (!me) return; clearTimeout(timer); timer = setTimeout(push, 800); }
  async function push() {
    timer = null;
    if (!me) return;
    if (pushing) { pushAgain = true; return; }
    pushing = true;
    try {
      const u = state.users[state.currentUser];
      if (u) {
        u.profilePic = await toUrl(u.profilePic);
        u.bannerPic = await toUrl(u.bannerPic);
        const pub = Object.assign({}, u);
        ['password', 'email', 'phone', 'followers', 'joinedAt'].forEach(k => delete pub[k]);
        const r = await sb.from('profiles').update({ data: pub }).eq('id', me.id);
        if (r.error) console.warn('[ehh] profile', r.error);
      }
      for (const [kind, arr] of [['post', state.posts], ['loop', state.loops]]) {
        const mine = arr.filter(x => x.author === state.currentUser);
        for (const x of mine) {
          if (server[kind].has(x.id)) continue;
          const media = await toUrl(x.media);
          if (typeof media === 'string' && media.startsWith('data:')) { showToast('Media upload failed, will retry', 'warning'); continue; }
          x.media = media;
          const { id, author, time, ...rest } = x;
          const r = await sb.from('posts').insert({ id, author_id: me.id, kind, data: rest });
          if (!r.error || r.error.code === '23505') server[kind].add(id); else console.warn('[ehh] insert', r.error);
        }
        const keep = new Set(mine.map(x => x.id));
        for (const id of [...server[kind]]) {
          if (keep.has(id)) continue;
          const r = await sb.from('posts').delete().eq('id', id);
          if (!r.error) server[kind].delete(id);
        }
      }
      for (const x of state.stories.filter(s => s.user === state.currentUser && !s.id)) {
        const media = String(await toUrl(x.media));
        if (media.startsWith('data:')) continue;
        x.media = media;
        const id = 's' + me.id.slice(0, 8) + x.time;
        const { user, time, views, likes, id: _i, ...rest } = x;
        const r = await sb.from('posts').insert({ id, author_id: me.id, kind: 'story', data: rest });
        if (!r.error || r.error.code === '23505') x.id = id;
      }
      for (const g of state.groups) {
        const mem = (g.members || []).find(m => (m.username || m) === state.currentUser);
        const role = mem && mem.role;
        g.pic = await toUrl(g.pic);
        if (String(g.pic).startsWith('data:')) continue;
        const { id, messages, ...gd } = g;
        const snap = JSON.stringify(gd);
        if (!(id in synced.groups)) {
          if (role !== 'owner') continue;
          const r = await sb.from('groups').insert({ id, owner_id: me.id, data: gd });
          if (!r.error) synced.groups[id] = snap;
        } else if (synced.groups[id] !== snap && (role === 'owner' || role === 'admin')) {
          const r = await sb.from('groups').update({ data: gd }).eq('id', id);
          if (!r.error) synced.groups[id] = snap;
        }
      }
      for (const id of Object.keys(synced.groups)) {
        if (state.groups.some(g => g.id === id)) continue;
        await sb.from('groups').delete().eq('id', id);
        delete synced.groups[id];
      }
      const bl = new Set(state.blockedUsers);
      for (const n of bl) if (!serverBlocks.has(n)) {
        const r = await sb.from('blocks').insert({ user_id: me.id, blocked: n });
        if (!r.error || r.error.code === '23505') serverBlocks.add(n);
      }
      for (const n of [...serverBlocks]) if (!bl.has(n)) {
        const r = await sb.from('blocks').delete().eq('user_id', me.id).eq('blocked', n);
        if (!r.error) serverBlocks.delete(n);
      }
      const out = [];
      state.globalMessages.forEach(m => { if (!m.id && m.user === state.currentUser) out.push(['global', m]); });
      Object.entries(state.directMessages).forEach(([k, a]) => a.forEach(m => { if (!m.id && m.from === state.currentUser) out.push(['dm:' + k, m]); }));
      state.groups.forEach(g => (g.messages || []).forEach(m => { if (!m.id && m.user === state.currentUser) out.push(['group:' + g.id, m]); }));
      for (const [channel, m] of out) {
        const { id, user, from, time, ...rest } = m;
        let bad = false;
        for (const k of ['image', 'media']) if (rest[k]) { rest[k] = await toUrl(rest[k]); if (String(rest[k]).startsWith('data:')) bad = true; }
        if (bad) continue;
        const r = await sb.from('messages').insert({ channel, sender_id: me.id, data: rest }).select('id').single();
        if (!r.error) { m.id = r.data.id; ['image', 'media'].forEach(k => { if (rest[k]) m[k] = rest[k]; }); }
      }
      localSave();
    } catch (e) { console.warn('[ehh] push failed', e); }
    finally { pushing = false; if (pushAgain) { pushAgain = false; schedulePush(); } }
  }
  window.saveState = function () { origSave(); schedulePush(); };

  async function refresh() {
    const a = document.activeElement;
    if (!me || pushing || timer || (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName))) return;
    if (await hydrate() && $('dashboard-screen').classList.contains('active')) renderAll();
  }

  async function afterLogin(isNew) {
    const { data } = await sb.auth.getUser();
    if (!data.user) return showToast('Session expired. Please log in again.', 'error');
    me = data.user;
    sb.from('admins').select('user_id').eq('user_id', me.id).then(r => { adminFlag = !r.error && (r.data || []).length > 0; });
    if (!(await hydrate()) || !state.currentUser) return;
    if (!chan) chan = sb.channel('ehh-msgs').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, p => onMsg(p.new)).subscribe();
    localSave();
    if (isNew) {
      document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
      $('selection-screen').classList.add('active');
      schedulePush();
    } else { enterDashboard(); showToast(`Welcome back, @${state.currentUser}! 🔥`, 'success'); }
    clearInterval(poll); poll = setInterval(refresh, 60000);
  }

  // ---------- sign up (email or phone OTP) ----------
  window.openOtpModal = function (desc) {
    $('otp-modal-desc').textContent = desc; $('otp-input').value = ''; $('otp-modal').classList.add('active');
  };
  window.handleSignupStart = async function (e) {
    e.preventDefault();
    const method = $('signup-method').value, username = $('signup-user').value.trim(), password = $('signup-pass').value;
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return showToast('Username: 3-20 letters, numbers or underscore', 'error');
    if (password.length < 8) return showToast('Password needs at least 8 characters', 'error');
    const free = await sb.rpc('username_available', { u: username });
    if (free.error) return showToast('Network problem, try again', 'error');
    if (!free.data) return showToast('Username taken', 'error');
    const options = { data: { username } };
    let res, where;
    if (method === 'email') {
      const email = $('signup-email').value.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showToast('Enter a valid email', 'error');
      pending = { email }; where = email;
      res = await sb.auth.signUp({ email, password, options });
    } else {
      const phone = phoneE164($('signup-phone').value);
      if (!/^\+\d{10,15}$/.test(phone)) return showToast('Enter a valid mobile number with country code', 'error');
      pending = { phone }; where = phone;
      res = await sb.auth.signUp({ phone, password, options });
    }
    if (res.error) return showToast(res.error.message, 'error');
    if (res.data.session) { pending = null; return afterLogin(true); } // only if confirmations are switched off
    openOtpModal(`We sent a 6-digit code to ${where}. Enter it below.`);
  };
  window.verifyOtpFlow = async function () {
    if (!pending) return;
    const token = $('otp-input').value.trim();
    const args = pending.email ? { email: pending.email, token, type: 'signup' } : { phone: pending.phone, token, type: 'sms' };
    const { error } = await sb.auth.verifyOtp(args);
    if (error) return showToast('Invalid or expired code', 'error');
    pending = null; closeOtpModal(); showToast('Verified! Account created 🎉', 'success');
    afterLogin(true);
  };

  // ---------- login / forgot password (server side via edge function) ----------
  window.handleLogin = async function (e) {
    e.preventDefault();
    const username = $('login-user').value.trim().replace('@', ''), password = $('login-pass').value;
    const { data, error } = await fn('login', { username, password });
    if (error || !data || !data.session) return showToast('Wrong username or password', 'error');
    const s = await sb.auth.setSession(data.session);
    if (s.error) return showToast('Login failed, try again', 'error');
    afterLogin(false);
  };
  window.sendForgotCode = async function () {
    const username = $('forgot-username-input').value.trim().replace('@', '');
    if (!username) return showToast('Enter your username', 'error');
    await fn('forgot', { username });
    resetUser = username;
    $('forgot-step-1').style.display = 'none'; $('forgot-step-2').style.display = 'block';
    $('forgot-code-desc').textContent = 'If @' + username + ' exists, a 6-digit code was sent to its email or phone.';
  };
  window.confirmForgotReset = async function () {
    const code = $('forgot-otp-input').value.trim(), nw = $('forgot-new-pass-input').value;
    if (nw.length < 8) return showToast('New password needs at least 8 characters', 'error');
    const { data, error } = await fn('reset', { username: resetUser, code, newPassword: nw });
    if (error || !data || !data.ok) return showToast('Invalid or expired code', 'error');
    closeForgotModal(); showToast('Password reset! You can log in now ✅', 'success');
  };

  // ---------- account settings ----------
  window.changeSubUsername = async function () {
    const nn = $('sub-username').value.trim(), old = state.currentUser;
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(nn)) return showToast('Username: 3-20 letters, numbers or underscore', 'error');
    if (nn === old) return;
    const { error } = await sb.from('profiles').update({ username: nn }).eq('id', me.id);
    if (error) return showToast(error.code === '23505' ? 'Username taken' : error.message, 'error');
    state.users[nn] = state.users[old]; delete state.users[old]; state.currentUser = nn;
    [state.posts, state.loops].forEach(a => a.forEach(x => { if (x.author === old) x.author = nn; }));
    localSave(); renderAll(); showToast('Username updated to @' + nn, 'success');
  };
  window.changeSubPassword = async function () {
    const cur = $('sub-cur-pass').value, nw = $('sub-new-pass').value;
    if (nw.length < 8) return showToast('Min 8 characters', 'error');
    const id = me.email ? { email: me.email } : { phone: me.phone.startsWith('+') ? me.phone : '+' + me.phone };
    const chk = await sb.auth.signInWithPassword(Object.assign({}, id, { password: cur }));
    if (chk.error) return showToast('Wrong current password', 'error');
    const { error } = await sb.auth.updateUser({ password: nw });
    showToast(error ? error.message : 'Password updated!', error ? 'error' : 'success');
  };
  ['toggleLikePost', 'toggleLikeLoop'].forEach(name => {
    const o = window[name];
    window[name] = function (id) { o.apply(this, arguments); if (me) sb.rpc('toggle_like', { pid: id }).then(r => r.error && console.warn(r.error)); };
  });
  window.logout = async function () {
    clearInterval(poll); clearTimeout(timer); timer = null;
    try { await sb.removeAllChannels(); } catch (e) {}
    chan = null;
    try { await sb.auth.signOut(); } catch (e) {}
    me = null; adminFlag = false; state.users = {}; state.posts = []; state.loops = []; state.stories = []; state.groups = []; state.globalMessages = []; state.directMessages = {};
    origLogout();
  };
  async function deleteAccount() {
    if (!confirm('Permanently delete your account and all your posts? This cannot be undone.')) return;
    const { error } = await sb.rpc('delete_my_account');
    if (error) return showToast('Could not delete account: ' + error.message, 'error');
    closeSettingsHub(); showToast('Account deleted', 'success'); window.logout();
  }
  const origHub = window.openSettingsHub;
  window.openSettingsHub = function () {
    origHub();
    const list = $('settings-main-list');
    if (list && !$('ehh-del')) {
      const b = document.createElement('button');
      b.id = 'ehh-del'; b.type = 'button'; b.className = 'btn btn-danger'; b.style.marginTop = '14px';
      b.textContent = 'Delete my account'; b.onclick = deleteAccount; list.appendChild(b);
      if (adminFlag) {
        const m = document.createElement('button');
        m.type = 'button'; m.className = 'btn btn-cyan'; m.style.marginTop = '14px'; m.textContent = '🛡️ Moderation queue'; m.onclick = openMod;
        list.insertBefore(m, b);
      }
    }
  };

  // reports go to the server so a moderator can act on them
  const origReport = window.reportContent;
  window.reportContent = function (target, reason) {
    origReport(target, reason);
    if (me) sb.from('reports').insert({ reporter_id: me.id, target: String(target).slice(0, 190), reason: String(reason || 'Abuse/Spam').slice(0, 190) }).then(r => r.error && console.warn(r.error));
  };
  // moderator queue (only shown to users listed in the admins table)
  async function openMod() {
    let box = $('ehh-mod');
    if (!box) { box = document.createElement('div'); box.id = 'ehh-mod'; box.style.cssText = 'position:fixed;inset:0;z-index:2000;background:var(--bg-main);color:var(--text-main);overflow:auto;padding:16px;'; document.body.appendChild(box); }
    box.style.display = 'block'; box.textContent = 'Loading…';
    const { data, error } = await sb.rpc('admin_reports');
    box.textContent = '';
    const head = document.createElement('div'); head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:12px';
    const title = document.createElement('strong'); title.textContent = '🛡️ Open reports (' + (data || []).length + ')';
    const close = document.createElement('button'); close.type = 'button'; close.className = 'btn btn-sm btn-ghost'; close.textContent = 'Close'; close.onclick = () => { box.style.display = 'none'; };
    head.append(title, close); box.append(head);
    if (error) { const e = document.createElement('div'); e.textContent = error.message; box.append(e); return; }
    (data || []).forEach(r => {
      const card = document.createElement('div'); card.className = 'form-box'; card.style.marginBottom = '10px';
      const info = document.createElement('div'); info.style.cssText = 'font-size:13px;white-space:pre-line;margin-bottom:8px';
      info.textContent = r.target + ' — ' + r.reason + '\nReported by @' + (r.reporter || '?') + ' · author @' + (r.author || 'unknown');
      card.append(info);
      [['Dismiss', 'dismiss', 'btn-ghost'], ['Remove content', 'remove', 'btn-cyan'], ['Delete user', 'ban', 'btn-danger']].forEach(([label, act, cls]) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-sm ' + cls; b.style.marginRight = '6px'; b.textContent = label;
        b.onclick = async () => {
          if (act === 'ban' && !confirm('Delete @' + (r.author || 'user') + ' and all their content?')) return;
          const res = await sb.rpc('admin_resolve', { rid: r.id, act });
          if (res.error) return showToast(res.error.message, 'error');
          showToast('Done', 'success'); openMod();
        };
        card.append(b);
      });
      box.append(card);
    });
  }

  // groups: joining must go through the server
  window.joinGroupByCode = async function () {
    const code = $('join-topic-code').value.trim().toUpperCase();
    const { data, error } = await sb.rpc('join_group', { c: code });
    if (error || !data) return showToast('Invalid code', 'error');
    $('join-topic-code').value = ''; showTopicPanel('');
    await hydrate(); renderGroupsTab(); openGroupChatModal(data);
  };
  window.randomGroup = async function () {
    const { data } = await sb.rpc('random_group');
    if (!data) return showToast('No new groups to join yet', 'warning');
    await hydrate(); renderGroupsTab(); openGroupChatModal(data);
  };

  // ---------- start ----------
  (async function init() {
    try { await loadScript('vendor/supabase.js'); }
    catch (e) { await loadScript('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js'); }
    sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
    const { data } = await sb.auth.getSession();
    if (data.session) afterLogin(false);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  })();
})();
