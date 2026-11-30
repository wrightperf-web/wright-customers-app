/* Wright Performance Customers — cloud sync core (shared by the PC app and the iPhone app).
 *
 * Remote layout in a private GitHub repo:
 *   db.json            all records (no local file paths, no settings)
 *   blobs/<sha256>     every tune file / attachment, content-addressed
 *
 * Merge rule: records are unioned by id; the newer updatedAt wins; deletes are
 * tombstones ({deleted:true}). Revision `sent` lists are unioned.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WPSync = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const COLLS = ['customers', 'vehicles', 'tunes', 'revisions', 'emails', 'queue'];
  const LOCAL_ONLY = { revisions: ['file'], emails: [] };

  // ---------- base64 ----------
  const hasBuffer = typeof Buffer !== 'undefined';
  function b64encode(u8) {
    if (hasBuffer) return Buffer.from(u8).toString('base64');
    let s = ''; const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }
  function b64decode(str) {
    str = String(str).replace(/\s+/g, '');
    if (hasBuffer) return new Uint8Array(Buffer.from(str, 'base64'));
    const bin = atob(str); const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  const utf8 = { enc: (s) => new TextEncoder().encode(s), dec: (u) => new TextDecoder().decode(u) };

  // ---------- strip / merge ----------
  function stripRecord(coll, r) {
    const o = { ...r };
    for (const k of LOCAL_ONLY[coll] || []) delete o[k];
    if (coll === 'emails' && o.attachments) o.attachments = o.attachments.map(({ file, ...a }) => a);
    return o;
  }
  function toRemote(data) {
    const out = { version: 1 };
    for (const c of COLLS) out[c] = (data[c] || []).map(r => stripRecord(c, r));
    return out;
  }
  const ts = (r) => r && (r.updatedAt || r.createdAt || r.date || '') || '';

  function mergeSent(a = [], b = []) {
    const key = (s) => s.messageId || s.at;
    const m = new Map(); for (const s of [...a, ...b]) if (!m.has(key(s))) m.set(key(s), s);
    return [...m.values()].sort((x, y) => (x.at || '').localeCompare(y.at || ''));
  }

  // Returns {data, changedLocal, changedRemote}. Local-only fields are kept from the local copy.
  function merge(local, remote) {
    const out = { ...local };
    let changedLocal = false, changedRemote = false;
    for (const c of COLLS) {
      const L = new Map((local[c] || []).map(r => [r.id, r]));
      const R = new Map((remote[c] || []).map(r => [r.id, r]));
      const ids = new Set([...L.keys(), ...R.keys()]);
      const list = [];
      for (const id of ids) {
        const l = L.get(id), r = R.get(id);
        let pick;
        if (!r) { pick = l; changedRemote = true; }
        else if (!l) { pick = { ...r }; changedLocal = true; }
        else {
          const lt = ts(l), rt = ts(r);
          pick = lt > rt ? { ...l } : { ...r };
          for (const k of LOCAL_ONLY[c] || []) if (l[k] !== undefined) pick[k] = l[k];
          if (c === 'emails' && pick.attachments && l.attachments) {
            pick.attachments = pick.attachments.map(a => { const la = l.attachments.find(x => x.id === a.id); return la && la.file ? { ...a, file: la.file } : a; });
          }
          if (c === 'revisions' && (l.sent || r.sent)) {
            const s = mergeSent(l.sent, r.sent);
            if (s.length !== (r.sent || []).length) changedRemote = true;
            if (s.length !== (l.sent || []).length) changedLocal = true;
            pick.sent = s;
          }
          const sameAsRemote = JSON.stringify(stripRecord(c, pick)) === JSON.stringify(r);
          const sameAsLocal = JSON.stringify(stripRecord(c, pick)) === JSON.stringify(stripRecord(c, l));
          if (!sameAsRemote) changedRemote = true;
          if (!sameAsLocal) changedLocal = true;
        }
        list.push(pick);
      }
      out[c] = list;
    }
    return { data: out, changedLocal, changedRemote };
  }

  // Every blob a database refers to: [{sha, size, name}]
  function blobRefs(data, maxBytes = 25 * 1048576) {
    const m = new Map();
    for (const r of data.revisions || []) if (!r.deleted && r.sha256) m.set(r.sha256, { sha: r.sha256, size: r.size, name: r.origName });
    for (const e of data.emails || []) if (!e.deleted) for (const a of e.attachments || []) if (a.sha256 && a.kind !== 'other' && a.size <= maxBytes) m.set(a.sha256, { sha: a.sha256, size: a.size, name: a.name });
    return [...m.values()];
  }

  // ---------- GitHub client ----------
  class GitHub {
    constructor({ token, repo, branch = 'main', api = 'https://api.github.com', fetchImpl }) {
      this.token = token; this.repo = repo; this.branch = branch; this.api = api.replace(/\/$/, '');
      this.f = fetchImpl || ((...a) => fetch(...a));
    }
    async req(method, path, body, accept = 'application/vnd.github+json') {
      const r = await this.f(`${this.api}/repos/${this.repo}${path}`, {
        method, headers: { Authorization: `Bearer ${this.token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status === 404) return { status: 404 };
      if (!r.ok) {
        let msg = ''; try { msg = (await r.json()).message; } catch {}
        const e = new Error(`GitHub ${r.status}: ${msg || r.statusText}`); e.status = r.status; throw e;
      }
      return { status: r.status, res: r };
    }
    async checkRepo() {
      const r = await this.f(`${this.api}/repos/${this.repo}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json' } });
      if (r.status === 404) throw new Error(`Repo ${this.repo} not found, or the token can't see it`);
      if (r.status === 401) throw new Error('GitHub token is invalid or expired');
      if (!r.ok) throw new Error('GitHub ' + r.status);
      const j = await r.json();
      if (j.permissions && !j.permissions.push) throw new Error('Token can read but not write this repo (needs Contents: Read and write)');
      return j;
    }
    async getFile(path) {
      const meta = await this.req('GET', `/contents/${path}?ref=${this.branch}`);
      if (meta.status === 404) return null;
      const j = await meta.res.json();
      let bytes;
      if (j.content && j.encoding === 'base64' && j.size < 900000) bytes = b64decode(j.content);
      else {
        const raw = await this.req('GET', `/git/blobs/${j.sha}`, null, 'application/vnd.github.raw');
        bytes = new Uint8Array(await raw.res.arrayBuffer());
      }
      return { sha: j.sha, bytes };
    }
    async putFile(path, bytes, sha, message) {
      const body = { message, content: b64encode(bytes), branch: this.branch };
      if (sha) body.sha = sha;
      try { const r = await this.req('PUT', `/contents/${path}`, body); const j = await r.res.json(); return j.content.sha; }
      catch (e) { if (e.status === 409 || e.status === 422) { e.conflict = true; } throw e; }
    }
    async listBlobs() {
      let r;
      try { r = await this.req('GET', `/git/trees/${this.branch}?recursive=1`); }
      catch (e) { if (e.status === 409) return new Set(); throw e; } // brand-new empty repo
      if (r.status === 404) return new Set();
      const j = await r.res.json();
      return new Set((j.tree || []).filter(t => t.type === 'blob' && t.path.startsWith('blobs/')).map(t => t.path.slice(6)));
    }
  }

  /* One full sync.
   * io = {
   *   getLocal(): data            current local database (with local-only fields)
   *   setLocal(data)              replace local database with merged data
   *   readBlob(sha): Uint8Array|null   bytes of a local file with this hash, if present
   *   wantBlob(ref): bool         should this device download it now? (PC: yes, phone: no)
   *   writeBlob(ref, bytes)       store a downloaded blob locally
   *   log(msg)
   * }
   */
  async function syncOnce(gh, io) {
    const log = io.log || (() => {});
    const stats = { pulled: 0, pushed: false, blobsUp: 0, blobsDown: 0 };
    for (let attempt = 0; attempt < 4; attempt++) {
      const remoteFile = await gh.getFile('db.json');
      const remote = remoteFile ? JSON.parse(utf8.dec(remoteFile.bytes)) : { version: 1 };
      const local = io.getLocal();
      const { data, changedLocal, changedRemote } = merge(local, remote);
      if (changedLocal) { io.setLocal(data); stats.pulled++; }
      // blobs first, so db.json never points at a missing file
      const have = await gh.listBlobs();
      for (const ref of blobRefs(data)) {
        if (have.has(ref.sha)) continue;
        const bytes = await io.readBlob(ref.sha);
        if (!bytes) continue;
        log(`uploading ${ref.name || ref.sha.slice(0, 8)}`);
        try { await gh.putFile(`blobs/${ref.sha}`, bytes, null, `file ${ref.name || ''}`.trim()); stats.blobsUp++; }
        catch (e) { if (!e.conflict) throw e; } // already there (raced)
        have.add(ref.sha);
      }
      if (changedRemote || !remoteFile) {
        try {
          await gh.putFile('db.json', utf8.enc(JSON.stringify(toRemote(data), null, 1)), remoteFile && remoteFile.sha, `sync ${new Date().toISOString()}`);
          stats.pushed = true;
        } catch (e) {
          if (e.conflict) { log('remote changed during sync, retrying'); continue; }
          throw e;
        }
      }
      // downloads
      for (const ref of blobRefs(data)) {
        if (!have.has(ref.sha) || !io.wantBlob(ref)) continue;
        if (await io.readBlob(ref.sha)) continue;
        log(`downloading ${ref.name || ref.sha.slice(0, 8)}`);
        const f = await gh.getFile(`blobs/${ref.sha}`);
        if (f) { await io.writeBlob(ref, f.bytes); stats.blobsDown++; }
      }
      return stats;
    }
    throw new Error('Sync kept colliding with another device; try again');
  }

  // ---------- byte diff (same output as the PC app) ----------
  function diffBytes(a, b, label) {
    if (a.length !== b.length) return { label, sizeMismatch: true, aSize: a.length, bSize: b.length };
    let bytes = 0; const regions = []; let cur = null;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) { bytes++; if (cur && i - cur.end <= 16) cur.end = i; else { cur = { start: i, end: i }; regions.push(cur); } }
    }
    return { label, bytes, regionCount: regions.length, regions: regions.slice(0, 200).map(r => [r.start, r.end - r.start + 1]) };
  }

  return { COLLS, merge, toRemote, blobRefs, GitHub, syncOnce, diffBytes, b64encode, b64decode };
});
