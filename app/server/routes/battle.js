// Battle map: the DM uploads a map, paints fog over it and places monsters from the field; everyone in the party
// places and moves character tokens (any party character, so one player can move for another without a device).
// Players never receive monsters that are hidden or stand in fog, and never get monster HP numbers.
import { Router } from 'express';
import { tx } from '../db.js';
import { HttpError, h, str, requireUser, requireMember, requireDm } from '../core.js';

const MAX_MAP = 20 * 1024 * 1024;
const FOG_COLS = 96; // fog resolution across the map; rows follow the aspect ratio
const SIZE_CELLS = { Tiny: 0.5, Small: 1, Medium: 1, Large: 2, Huge: 3, Gargantuan: 4 };
const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));

function decodeMap(img) {
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(String(img || ''));
  if (!m) throw new HttpError(400, 'Battle maps must be JPEG, PNG, WebP or GIF images');
  const data = Buffer.from(m[2], 'base64');
  if (data.length > MAX_MAP) throw new HttpError(413, 'Map image too large (max 20 MB)');
  return { mime: m[1], data };
}

const fogSize = (w, h) => ({ cols: FOG_COLS, rows: Math.max(1, Math.round((FOG_COLS * h) / Math.max(1, w))) });
/** Is the point (0..1, 0..1) under fog? */
export function fogged(map, x, y) {
  if (!map.fog || !map.fog_cols) return false;
  const c = Math.min(map.fog_cols - 1, Math.floor(clamp01(x) * map.fog_cols));
  const r = Math.min(map.fog_rows - 1, Math.floor(clamp01(y) * map.fog_rows));
  return map.fog[r * map.fog_cols + c] === '1';
}

function getMap(db, campaignId, id) {
  const m = db.prepare('SELECT id, campaign_id, name, width, height, grid, fog, fog_cols, fog_rows, active, version, updated_at FROM battle_maps WHERE id = ? AND campaign_id = ?')
    .get(Number(id), Number(campaignId));
  if (!m) throw new HttpError(404, 'Battle map not found');
  return m;
}
const bump = (db, mapId) => db.prepare("UPDATE battle_maps SET version = version + 1, updated_at = datetime('now') WHERE id = ?").run(mapId);

/** The current battle: maps list, the shown map, its fog and tokens. `v` = the version the caller has (→ unchanged). */
export function getBattle(db, user, campaignId, { map: wanted, v } = {}) {
  const role = requireMember(db, user, campaignId);
  const dm = role === 'dm';
  const cid = Number(campaignId);
  const maps = db.prepare(`SELECT id, name, width, height, active, version FROM battle_maps WHERE campaign_id = ? ${dm ? '' : 'AND active = 1'} ORDER BY id`).all(cid)
    .map((m) => ({ ...m, active: !!m.active }));
  // Players always see the map the DM is showing; the DM can open any map.
  const pick = (dm && maps.find((m) => String(m.id) === String(wanted))) || maps.find((m) => m.active) || (dm ? maps[0] : null);
  if (!pick) return { role, maps, map: null, tokens: [] };
  if (v != null && String(v) === String(pick.version)) return { role, unchanged: true, map: { id: pick.id, version: pick.version } };
  const map = getMap(db, cid, pick.id);
  const rows = db.prepare(
    `SELECT t.*, c.name AS char_name, c.data AS char_data, u.color AS char_color,
            f.name AS mon_name, f.hp, f.hp_max, f.ac, f.conditions, f.data AS mon_data
     FROM map_tokens t
     LEFT JOIN characters c ON c.id = t.character_id LEFT JOIN users u ON u.id = c.user_id
     LEFT JOIN field_monsters f ON f.id = t.field_id
     WHERE t.map_id = ? ORDER BY t.id`
  ).all(map.id);
  const tokens = [];
  for (const t of rows) {
    if (t.kind === 'character') {
      let portrait = false;
      try { portrait = !!JSON.parse(t.char_data || '{}').portrait; } catch { /* old data */ }
      tokens.push({ id: t.id, kind: 'character', character_id: t.character_id, label: t.char_name, color: t.char_color || '#4f9dde', portrait, x: t.x, y: t.y, size: t.size });
    } else {
      // Players: nothing about monsters that are hidden or in the fog, and no HP numbers.
      if (!dm && (t.hidden || fogged(map, t.x, t.y))) continue;
      const down = t.hp_max > 0 && t.hp <= 0;
      tokens.push({
        id: t.id, kind: 'monster', field_id: t.field_id, label: t.mon_name, x: t.x, y: t.y, size: t.size, down,
        ...(dm ? { hidden: !!t.hidden, hp: t.hp, hp_max: t.hp_max, ac: t.ac, conditions: t.conditions, in_fog: fogged(map, t.x, t.y) } : {}),
      });
    }
  }
  // Drawings and text: players get neither DM-only marks nor marks hidden under fog (text there could give it away).
  const marks = db.prepare('SELECT id, kind, color, size, points, text, x, y, dm_only, author_id FROM map_marks WHERE map_id = ? ORDER BY id').all(map.id)
    .map((k) => ({ ...k, points: JSON.parse(k.points), dm_only: !!k.dm_only, mine: k.author_id === user.id }))
    .filter((k) => dm || (!k.dm_only && (k.kind === 'text' ? !fogged(map, k.x, k.y) : k.points.some(([px, py]) => !fogged(map, px, py)))))
    .map(({ author_id, ...k }) => k);
  const characters = db.prepare(
    `SELECT c.id, c.name, c.data, u.color FROM characters c JOIN users u ON u.id = c.user_id
     WHERE c.campaign_id = ? AND c.archived_at IS NULL ORDER BY c.name`
  ).all(cid).map((c) => { let portrait = false; try { portrait = !!JSON.parse(c.data).portrait; } catch { /* */ } return { id: c.id, name: c.name, color: c.color, portrait }; });
  const field = dm ? db.prepare('SELECT id, name, hp, hp_max, data FROM field_monsters WHERE campaign_id = ? ORDER BY sort, id').all(cid)
    .map((f) => ({ id: f.id, name: f.name, hp: f.hp, hp_max: f.hp_max, size: JSON.parse(f.data || '{}').size || 'Medium' })) : undefined;
  return { role, maps, map: { ...map, active: !!map.active }, tokens, marks, characters, field };
}

export function createBattleMap(db, user, campaignId, b) {
  requireDm(db, user, campaignId);
  const cid = Number(campaignId);
  let img;
  if (b.from_map) {
    // Start from one of the party's maps (Maps tab) without uploading it again.
    img = db.prepare('SELECT mime, data, title FROM party_maps WHERE id = ? AND campaign_id = ?').get(Number(b.from_map), cid);
    if (!img) throw new HttpError(404, 'Map not found');
  } else img = decodeMap(b.image);
  const w = Math.round(Number(b.width)), hgt = Math.round(Number(b.height));
  if (!(w > 0 && hgt > 0)) throw new HttpError(400, 'Missing image size');
  const { cols, rows } = fogSize(w, hgt);
  // A new map starts fully fogged unless the DM chose otherwise: reveal what the party can see.
  const fog = (b.fog === false ? '0' : '1').repeat(cols * rows);
  const first = !db.prepare('SELECT 1 FROM battle_maps WHERE campaign_id = ?').get(cid);
  const id = db.prepare('INSERT INTO battle_maps(campaign_id, name, mime, data, width, height, grid, fog, fog_cols, fog_rows, active) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(cid, str(b.name, 120).trim() || img.title || 'Battle map', img.mime, img.data, w, hgt, Math.max(0, Number(b.grid) || 0), fog, cols, rows, first ? 1 : 0).lastInsertRowid;
  return { id: Number(id) };
}

export function updateBattleMap(db, user, campaignId, id, b) {
  requireDm(db, user, campaignId);
  const m = getMap(db, campaignId, id);
  tx(db, () => {
    if (b.name != null) db.prepare('UPDATE battle_maps SET name = ? WHERE id = ?').run(str(b.name, 120).trim() || m.name, m.id);
    if (b.grid != null) db.prepare('UPDATE battle_maps SET grid = ? WHERE id = ?').run(Math.max(0, Math.min(1000, Number(b.grid) || 0)), m.id);
    if (b.fog != null) {
      const fog = String(b.fog);
      if (fog.length !== m.fog_cols * m.fog_rows || /[^01]/.test(fog)) throw new HttpError(400, 'Bad fog');
      db.prepare('UPDATE battle_maps SET fog = ? WHERE id = ?').run(fog, m.id);
    }
    // Showing a map to the players hides the others (one battle at a time).
    if (b.active === true) db.prepare('UPDATE battle_maps SET active = (id = ?) WHERE campaign_id = ?').run(m.id, m.campaign_id);
    if (b.active === false) db.prepare('UPDATE battle_maps SET active = 0 WHERE id = ?').run(m.id);
    bump(db, m.id);
  });
  return { ok: true };
}

export function deleteBattleMap(db, user, campaignId, id) {
  requireDm(db, user, campaignId);
  db.prepare('DELETE FROM battle_maps WHERE id = ? AND campaign_id = ?').run(Number(id), Number(campaignId));
  return { ok: true };
}

export function battleMapImage(db, user, campaignId, id) {
  const role = requireMember(db, user, campaignId);
  const m = db.prepare('SELECT mime, data, active FROM battle_maps WHERE id = ? AND campaign_id = ?').get(Number(id), Number(campaignId));
  if (!m || (role !== 'dm' && !m.active)) throw new HttpError(404, 'Battle map not found');
  return m;
}

/** Place a token. Players: party characters only. DM: characters and monsters from the field. */
export function addToken(db, user, campaignId, mapId, b) {
  const role = requireMember(db, user, campaignId);
  const m = getMap(db, campaignId, mapId);
  if (role !== 'dm' && !m.active) throw new HttpError(404, 'Battle map not found');
  const x = clamp01(b.x ?? 0.5), y = clamp01(b.y ?? 0.5);
  let id;
  if (b.character_id) {
    const c = db.prepare('SELECT id FROM characters WHERE id = ? AND campaign_id = ?').get(Number(b.character_id), m.campaign_id);
    if (!c) throw new HttpError(404, 'That character is not in this party');
    const existing = db.prepare("SELECT id FROM map_tokens WHERE map_id = ? AND kind = 'character' AND character_id = ?").get(m.id, c.id);
    if (existing) { db.prepare('UPDATE map_tokens SET x = ?, y = ? WHERE id = ?').run(x, y, existing.id); id = existing.id; }
    else id = Number(db.prepare("INSERT INTO map_tokens(map_id, kind, character_id, x, y) VALUES(?, 'character', ?, ?, ?)").run(m.id, c.id, x, y).lastInsertRowid);
  } else if (b.field_id) {
    if (role !== 'dm') throw new HttpError(403, 'Only the DM can place monsters');
    const f = db.prepare('SELECT id, data FROM field_monsters WHERE id = ? AND campaign_id = ?').get(Number(b.field_id), m.campaign_id);
    if (!f) throw new HttpError(404, 'That monster is not on the field');
    const existing = db.prepare("SELECT id FROM map_tokens WHERE map_id = ? AND kind = 'monster' AND field_id = ?").get(m.id, f.id);
    const size = SIZE_CELLS[JSON.parse(f.data || '{}').size] ?? 1;
    if (existing) { db.prepare('UPDATE map_tokens SET x = ?, y = ? WHERE id = ?').run(x, y, existing.id); id = existing.id; }
    else id = Number(db.prepare("INSERT INTO map_tokens(map_id, kind, field_id, x, y, size) VALUES(?, 'monster', ?, ?, ?, ?)").run(m.id, f.id, x, y, size).lastInsertRowid);
  } else throw new HttpError(400, 'Pick a character or a monster');
  bump(db, m.id);
  return { id };
}

function token(db, campaignId, mapId, tokenId, role) {
  const m = getMap(db, campaignId, mapId);
  const t = db.prepare('SELECT * FROM map_tokens WHERE id = ? AND map_id = ?').get(Number(tokenId), m.id);
  if (!t) throw new HttpError(404, 'Token not found');
  if (role !== 'dm' && (t.kind !== 'character' || !m.active)) throw new HttpError(403, 'Only the DM can change that');
  return { m, t };
}

/** Move a token (anyone: characters; DM: everything, plus size and hidden). */
export function updateToken(db, user, campaignId, mapId, tokenId, b) {
  const role = requireMember(db, user, campaignId);
  const { m, t } = token(db, campaignId, mapId, tokenId, role);
  const x = b.x != null ? clamp01(b.x) : t.x, y = b.y != null ? clamp01(b.y) : t.y;
  const size = role === 'dm' && b.size != null ? Math.max(0.25, Math.min(8, Number(b.size) || 1)) : t.size;
  const hidden = role === 'dm' && b.hidden != null ? (b.hidden ? 1 : 0) : t.hidden;
  db.prepare('UPDATE map_tokens SET x = ?, y = ?, size = ?, hidden = ? WHERE id = ?').run(x, y, size, hidden, t.id);
  bump(db, m.id);
  return { ok: true };
}

export function removeToken(db, user, campaignId, mapId, tokenId) {
  const role = requireMember(db, user, campaignId);
  const { m, t } = token(db, campaignId, mapId, tokenId, role);
  db.prepare('DELETE FROM map_tokens WHERE id = ?').run(t.id);
  bump(db, m.id);
  return { ok: true };
}

const COLOR = /^#[0-9a-f]{6}$/i;
/** Draw a line ({ kind: 'line', points: [[x, y]…] }) or write a label ({ kind: 'text', text, x, y }) on the map. */
export function addMark(db, user, campaignId, mapId, b) {
  const role = requireMember(db, user, campaignId);
  const m = getMap(db, campaignId, mapId);
  if (role !== 'dm' && !m.active) throw new HttpError(404, 'Battle map not found');
  const color = COLOR.test(b.color || '') ? b.color : '#ff5252';
  const size = Math.max(0.25, Math.min(8, Number(b.size) || 1));
  const dmOnly = role === 'dm' && b.dm_only ? 1 : 0;
  let id;
  if (b.kind === 'line') {
    const pts = (Array.isArray(b.points) ? b.points : []).slice(0, 2000).map((p) => [Math.round(clamp01(p?.[0]) * 1e4) / 1e4, Math.round(clamp01(p?.[1]) * 1e4) / 1e4]);
    if (pts.length < 2) throw new HttpError(400, 'A line needs at least two points');
    id = db.prepare("INSERT INTO map_marks(map_id, kind, color, size, points, dm_only, author_id) VALUES(?, 'line', ?, ?, ?, ?, ?)").run(m.id, color, size, JSON.stringify(pts), dmOnly, user.id).lastInsertRowid;
  } else if (b.kind === 'text') {
    const text = str(b.text, 200).trim();
    if (!text) throw new HttpError(400, 'Write something');
    id = db.prepare("INSERT INTO map_marks(map_id, kind, color, size, text, x, y, dm_only, author_id) VALUES(?, 'text', ?, ?, ?, ?, ?, ?, ?)").run(m.id, color, size, text, clamp01(b.x), clamp01(b.y), dmOnly, user.id).lastInsertRowid;
  } else throw new HttpError(400, 'Unknown mark');
  bump(db, m.id);
  return { id: Number(id) };
}

/** Erase one mark (players: their own) or, for the DM, all of them (`id` = 'all'). */
export function removeMark(db, user, campaignId, mapId, markId) {
  const role = requireMember(db, user, campaignId);
  const m = getMap(db, campaignId, mapId);
  if (markId === 'all') {
    if (role !== 'dm') throw new HttpError(403, 'Only the DM can clear the map');
    db.prepare('DELETE FROM map_marks WHERE map_id = ?').run(m.id);
  } else {
    const k = db.prepare('SELECT id, author_id FROM map_marks WHERE id = ? AND map_id = ?').get(Number(markId), m.id);
    if (!k) throw new HttpError(404, 'Already gone');
    if (role !== 'dm' && (k.author_id !== user.id || !m.active)) throw new HttpError(403, 'You can only erase your own drawings');
    db.prepare('DELETE FROM map_marks WHERE id = ?').run(k.id);
  }
  bump(db, m.id);
  return { ok: true };
}

export function battleRouter(db) {
  const r = Router();
  r.get('/campaigns/:cid/battle', h((req) => getBattle(db, requireUser(req), req.params.cid, req.query)));
  r.post('/campaigns/:cid/battle/maps', h((req) => createBattleMap(db, requireUser(req), req.params.cid, req.body)));
  r.patch('/campaigns/:cid/battle/maps/:id', h((req) => updateBattleMap(db, requireUser(req), req.params.cid, req.params.id, req.body)));
  r.delete('/campaigns/:cid/battle/maps/:id', h((req) => deleteBattleMap(db, requireUser(req), req.params.cid, req.params.id)));
  r.get('/campaigns/:cid/battle/maps/:id/image', h((req, res) => {
    const img = battleMapImage(db, requireUser(req), req.params.cid, req.params.id);
    res.type(img.mime).set('Cache-Control', 'private, max-age=86400').send(Buffer.from(img.data));
  }));
  r.post('/campaigns/:cid/battle/maps/:id/tokens', h((req) => addToken(db, requireUser(req), req.params.cid, req.params.id, req.body)));
  r.patch('/campaigns/:cid/battle/maps/:id/tokens/:tid', h((req) => updateToken(db, requireUser(req), req.params.cid, req.params.id, req.params.tid, req.body)));
  r.delete('/campaigns/:cid/battle/maps/:id/tokens/:tid', h((req) => removeToken(db, requireUser(req), req.params.cid, req.params.id, req.params.tid)));
  r.post('/campaigns/:cid/battle/maps/:id/marks', h((req) => addMark(db, requireUser(req), req.params.cid, req.params.id, req.body)));
  r.delete('/campaigns/:cid/battle/maps/:id/marks/:mid', h((req) => removeMark(db, requireUser(req), req.params.cid, req.params.id, req.params.mid)));
  return r;
}
