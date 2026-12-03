/* =========================================================
   SplitEasy — Supabase data layer (accounts, storage, realtime)
   Active only when config.js has a Supabase URL and anon key.
   ========================================================= */
(function(){
  const cfg = window.SPLITEASY_CONFIG || {};
  const configured = !!(cfg.supabaseUrl && cfg.supabaseAnonKey);
  const libLoaded = !!(window.supabase && window.supabase.createClient);

  const Cloud = {
    configured,
    enabled: configured && libLoaded,
    sb: null,
    userId: null
  };
  window.Cloud = Cloud;
  if(!Cloud.enabled) return;

  const sb = Cloud.sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    db: { schema: 'billsplit' }, // OneDB: this app's tables live in the "billsplit" schema
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' }
  });

  function check({ data, error }){
    if(error) throw new Error(error.message || 'Request failed');
    return data;
  }

  /* ---------- row mapping ---------- */
  function geoOf(r){ return r.geo_lat != null && r.geo_lng != null ? { lat: r.geo_lat, lng: r.geo_lng } : null; }
  function ts(v){ return v ? Date.parse(v.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(v) ? v : v + 'Z') : Date.now(); }

  function rowToEntry(r){
    return {
      id: r.id,
      splitId: r.split_id,
      datetime: String(r.occurred_at || '').slice(0, 16),
      amount: Number(r.amount),
      sign: Number(r.sign) < 0 ? -1 : 1,
      purpose: r.purpose,
      payVia: r.pay_via || '',
      paidBy: r.paid_by,
      location: r.location || '',
      geo: geoOf(r),
      note: r.note || '',
      category: r.category || '',
      splitAmong: r.split_among || [],
      addedBy: r.added_by,
      createdAt: ts(r.created_at),
      updatedAt: ts(r.updated_at),
      updatedBy: r.updated_by
    };
  }

  function entryToRow(splitId, en){
    return {
      id: en.id,
      split_id: splitId,
      occurred_at: en.datetime,
      amount: en.amount,
      sign: en.sign,
      purpose: en.purpose,
      pay_via: en.payVia || '',
      paid_by: en.paidBy,
      location: en.location || '',
      geo_lat: en.geo ? en.geo.lat : null,
      geo_lng: en.geo ? en.geo.lng : null,
      note: en.note || '',
      split_among: en.splitAmong,
      added_by: en.addedBy,
      updated_by: en.updatedBy,
      ...(categoryColumn ? { category: en.category || '' } : {})
    };
  }
  // Until the `category` column exists in the database (see supabase/schema.sql) entries are saved
  // without it. Balances stay correct; categories just aren't kept on the server copy.
  let categoryColumn = true;
  async function writeEntries(build){
    try{ return check(await build()); }
    catch(err){
      if(!categoryColumn || !/category/i.test(err.message)) throw err;
      categoryColumn = false;
      return check(await build());
    }
  }

  // Columns of a split row that the app edits directly (people go through RPCs).
  // Each person's email lives in splits.people ({ "Rahul": { "email": "…" } }). Until that
  // column exists in the database we quietly leave it out (emails then stay on this device).
  let peopleColumn = true;
  // Same for the split's top note (splits.note).
  let noteColumn = true;
  function splitMetaToRow(s){
    const row = {
      name: s.name,
      type: s.type,
      currency: s.currency,
      location: s.location || '',
      geo_lat: s.geo ? s.geo.lat : null,
      geo_lng: s.geo ? s.geo.lng : null,
      pay_modes: s.payModes,
      updated_by: s.updatedBy
    };
    if(peopleColumn) row.people = s.people || {};
    if(noteColumn) row.note = s.note || '';
    return row;
  }
  async function writeSplit(run){
    for(;;){
      try{ return check(await run()); }
      catch(err){
        if(peopleColumn && /people/i.test(err.message)) peopleColumn = false;
        else if(noteColumn && /note/i.test(err.message)) noteColumn = false;
        else throw err;
      }
    }
  }

  function applySplitRow(target, r){
    Object.assign(target, {
      id: r.id,
      name: r.name,
      type: r.type,
      currency: r.currency,
      location: r.location || '',
      geo: geoOf(r),
      members: r.members || [],
      note: r.note ?? target.note ?? '',
      payModes: r.pay_modes || [],
      people: r.people || target.people || {},
      shareCode: r.share_code,
      createdBy: r.created_by_name,
      createdById: r.created_by,
      createdAt: ts(r.created_at),
      updatedAt: ts(r.updated_at),
      updatedBy: r.updated_by
    });
    return target;
  }

  function rowToSplit(r){
    const s = applySplitRow({ cloud: true, entries: [] }, r);
    s.entries = (r.entries || []).map(rowToEntry);
    const access = r.split_members || [];
    const mine = access.find(m => m.user_id === Cloud.userId);
    s.role = mine ? mine.role : (r.created_by === Cloud.userId ? 'owner' : 'editor');
    s.collaborators = access.length;
    return s;
  }

  const SPLIT_SELECT = '*, entries(*), split_members(user_id, role)';

  /* ---------- auth ---------- */
  Cloud.onAuthChange = function(cb){
    sb.auth.onAuthStateChange((event, session) => { setTimeout(() => cb(event, session), 0); });
  };
  Cloud.getSession = async function(){
    const { data } = await sb.auth.getSession();
    return data.session;
  };
  Cloud.profileFor = async function(session){
    Cloud.userId = session.user.id;
    const { data } = await sb.from('profiles').select('display_name, email').eq('id', session.user.id).maybeSingle();
    const meta = session.user.user_metadata || {};
    const emailName = (session.user.email || '').split('@')[0];
    const googleName = String(meta.full_name || meta.name || '').trim().slice(0, 40);
    let name = (data && data.display_name) || meta.display_name || googleName || emailName;
    // New Google users get a profile named after their email; switch to their real name once.
    if(googleName && data && data.display_name === emailName){
      name = googleName;
      await sb.from('profiles').update({ display_name: name }).eq('id', session.user.id);
    }
    const avatar = meta.avatar_url || meta.picture || '';
    // Share the photo with the people in your splits (no-op until avatar_url exists in the schema).
    if(avatar) sb.from('profiles').update({ avatar_url: avatar }).eq('id', session.user.id).then(() => {});
    return { id: session.user.id, email: session.user.email, name, avatar };
  };
  // Everyone with access to a split: [{ id, name, email, avatar }]. Falls back to names only if
  // the avatar_url column hasn't been added to the database yet.
  Cloud.splitPeople = async function(s){
    let res = await sb.from('split_members').select('user_id, profiles(display_name, email, avatar_url)').eq('split_id', s.id);
    if(res.error) res = await sb.from('split_members').select('user_id, profiles(display_name, email)').eq('split_id', s.id);
    return check(res).map(r => ({
      id: r.user_id,
      name: (r.profiles && r.profiles.display_name) || '',
      email: ((r.profiles && r.profiles.email) || '').toLowerCase(),
      avatar: (r.profiles && r.profiles.avatar_url) || ''
    })).filter(p => p.name);
  };
  // { name, avatar } if someone has signed up with this email, null if not,
  // undefined if the lookup function isn't in the database yet.
  Cloud.findUser = async function(email){
    const { data, error } = await sb.rpc('find_user_by_email', { p_email: email });
    if(error){
      if(/find_user_by_email|schema cache|does not exist/i.test(error.message)) return undefined;
      throw new Error(error.message);
    }
    const row = Array.isArray(data) ? data[0] : data;
    return row && row.display_name ? { name: row.display_name, avatar: row.avatar_url || '' } : null;
  };
  // Redirects to Google; comes back to this page with the session (new users are created automatically).
  Cloud.signInWithGoogle = async () => check(await sb.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } }
  }));
  Cloud.signOut = async () => {
    if(channel){ await sb.removeChannel(channel); channel = null; }
    check(await sb.auth.signOut());
    Cloud.userId = null;
  };
  Cloud.updateName = async (name) => {
    check(await sb.from('profiles').update({ display_name: name }).eq('id', Cloud.userId));
    await sb.auth.updateUser({ data: { display_name: name } });
  };

  /* ---------- splits ---------- */
  Cloud.loadAll = async function(){
    const rows = check(await sb.from('splits').select(SPLIT_SELECT).order('updated_at', { ascending: false }));
    const out = {};
    rows.forEach(r => { out[r.id] = rowToSplit(r); });
    return out;
  };
  Cloud.loadSplit = async function(id){
    const r = check(await sb.from('splits').select(SPLIT_SELECT).eq('id', id).maybeSingle());
    return r ? rowToSplit(r) : null;
  };
  Cloud.createSplit = async function(s){
    await writeSplit(() => sb.from('splits').insert({
      id: s.id, ...splitMetaToRow(s), members: s.members, created_by: Cloud.userId, created_by_name: s.createdBy
    }));
    return Cloud.loadSplit(s.id);
  };
  Cloud.saveSplitMeta = async s => writeSplit(() => sb.from('splits').update(splitMetaToRow(s)).eq('id', s.id));
  Cloud.deleteSplit = async s => check(await sb.from('splits').delete().eq('id', s.id));
  Cloud.leaveSplit = async s => check(await sb.from('split_members').delete().eq('split_id', s.id).eq('user_id', Cloud.userId));

  /* ---------- people (names in a split) ---------- */
  Cloud.addPerson = async (s, name) => check(await sb.rpc('add_person', { p_split: s.id, p_name: name }));
  Cloud.renamePerson = async (s, oldName, newName) => check(await sb.rpc('rename_person', { p_split: s.id, p_old: oldName, p_new: newName }));
  Cloud.removePerson = async (s, name) => check(await sb.rpc('remove_person', { p_split: s.id, p_name: name }));

  /* ---------- entries ---------- */
  Cloud.saveEntry = async (s, en) => writeEntries(() => sb.from('entries').upsert(entryToRow(s.id, en)));
  Cloud.deleteEntry = async en => check(await sb.from('entries').delete().eq('id', en.id));

  /* ---------- sharing ---------- */
  Cloud.collaborators = async function(s){
    const members = check(await sb.from('split_members')
      .select('user_id, role, joined_at, profiles(display_name, email)')
      .eq('split_id', s.id).order('joined_at'));
    const invites = check(await sb.from('split_invites').select('email, created_at').eq('split_id', s.id).order('created_at'));
    return {
      members: members.map(m => ({
        userId: m.user_id, role: m.role,
        name: m.profiles ? m.profiles.display_name : '', email: m.profiles ? m.profiles.email : ''
      })),
      invites: invites.map(i => i.email)
    };
  };
  Cloud.invite = async (s, email) => check(await sb.rpc('invite_to_split', { p_split: s.id, p_email: email }));
  Cloud.cancelInvite = async (s, email) => check(await sb.from('split_invites').delete().eq('split_id', s.id).eq('email', email));
  Cloud.removeCollaborator = async (s, userId) => check(await sb.from('split_members').delete().eq('split_id', s.id).eq('user_id', userId));
  Cloud.joinByCode = async code => check(await sb.rpc('join_split', { p_code: code }));
  Cloud.acceptInvites = async () => check(await sb.rpc('accept_invites'));
  Cloud.resetShareCode = async s => check(await sb.rpc('reset_share_code', { p_split: s.id }));

  // Copy a split saved on this device (or from an old share link) into the account.
  Cloud.uploadSplit = async function(local){
    const id = crypto.randomUUID();
    await writeSplit(() => sb.from('splits').insert({
      id,
      ...splitMetaToRow(local),
      members: local.members,
      created_by: Cloud.userId,
      created_by_name: local.createdBy
    }));
    const build = () => (local.entries || []).filter(e => !e.deleted).map(e => {
      const row = entryToRow(id, e);
      row.id = crypto.randomUUID();
      return row;
    });
    if(build().length) await writeEntries(() => sb.from('entries').insert(build()));
    return Cloud.loadSplit(id);
  };

  /* ---------- realtime ---------- */
  // One channel for everything; row-level security decides which rows each user receives.
  let channel = null;
  Cloud.subscribe = async function(h){
    if(channel){ const old = channel; channel = null; await sb.removeChannel(old); }
    channel = sb.channel('spliteasy-sync')
      .on('postgres_changes', { event: '*', schema: 'billsplit', table: 'entries' }, p => {
        if(p.eventType === 'DELETE') h.entryDeleted(p.old.id);
        else h.entryChanged(rowToEntry(p.new));
      })
      .on('postgres_changes', { event: '*', schema: 'billsplit', table: 'splits' }, p => {
        if(p.eventType === 'DELETE') h.splitDeleted(p.old.id);
        else h.splitChanged(p.new.id, row => applySplitRow(row, p.new));
      })
      .on('postgres_changes', { event: '*', schema: 'billsplit', table: 'split_members' }, p => {
        h.accessChanged(p.eventType, p.new && p.new.split_id ? p.new : p.old);
      })
      .subscribe(status => h.status && h.status(status));
    return channel;
  };
})();
