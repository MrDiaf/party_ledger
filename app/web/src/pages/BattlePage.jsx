import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fileToDataUrl, resizeImage } from '../api.js';
import { ErrorBox, Modal, useAction, useApp, NeedParty } from '../components/ui.jsx';

const imageUrl = (cid, id) => `/api/campaigns/${cid}/battle/maps/${id}/image`;
const initials = (name) => String(name || '?').replace(/\s+\d+$/, '').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() + (/\s(\d+)$/.exec(name || '')?.[1] || '');

/** Read a picked image as a data URL plus its natural size (huge files are shrunk, details kept). */
async function readMapFile(file) {
  if (!file?.type.startsWith('image/')) throw new Error('Pick an image file (JPEG, PNG, WebP or GIF)');
  const url = file.size <= 12 * 1024 * 1024 ? await fileToDataUrl(file) : await resizeImage(file, 6000, 0.9);
  const { width, height } = await imageSize(url);
  return { image: url, width, height };
}
const imageSize = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res({ width: i.naturalWidth, height: i.naturalHeight }); i.onerror = rej; i.src = src; });

/** Live battle state, polled every 2 s (the server answers "unchanged" when nothing moved). */
function useBattle(cid, mapId) {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const ver = useRef(null);
  const load = useCallback(async (force) => {
    if (!cid) return;
    try {
      const q = new URLSearchParams();
      if (mapId) q.set('map', mapId);
      if (!force && ver.current?.map === mapId && ver.current?.v != null) q.set('v', ver.current.v);
      const r = await api.get(`/campaigns/${cid}/battle?${q}`);
      setError(null);
      if (r.unchanged) return;
      ver.current = { map: mapId, v: r.map?.version };
      setState(r);
    } catch (e) { setError(e); }
  }, [cid, mapId]);
  useEffect(() => {
    load(true);
    const t = setInterval(() => { if (!document.hidden) load(false); }, 2000);
    return () => clearInterval(t);
  }, [load]);
  return { state, setState, error, reload: () => load(true) };
}

function NewMapModal({ cid, onDone, onClose }) {
  const [f, setF] = useState({ name: '', fog: true });
  const [file, setFile] = useState(null);
  const [fromMap, setFromMap] = useState('');
  const [maps, setMaps] = useState([]);
  const [run, busy, err] = useAction();
  useEffect(() => { api.get(`/campaigns/${cid}/maps`).then(setMaps).catch(() => {}); }, [cid]);
  return (
    <Modal title="New battle map" onClose={onClose}>
      <div className="stack">
        <div><label>Name</label><input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Goblin cave" /></div>
        <div><label>Image</label>
          <input type="file" accept="image/*" onChange={(e) => run(async () => { setFile(await readMapFile(e.target.files[0])); setFromMap(''); })} />
          {file && <div className="muted small">{file.width} × {file.height} px</div>}
        </div>
        {maps.length > 0 && (
          <div><label>…or use one of the party's maps</label>
            <select value={fromMap} onChange={(e) => { setFromMap(e.target.value); setFile(null); }}>
              <option value="">—</option>{maps.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
            </select>
          </div>
        )}
        <label className="inline"><input type="checkbox" checked={f.fog} onChange={(e) => setF({ ...f, fog: e.target.checked })} /> Start covered in fog (reveal parts as the party explores)</label>
        <ErrorBox error={err} />
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || (!file && !fromMap)} onClick={() => run(async () => {
            let body;
            if (fromMap) {
              const size = await imageSize(`/api/campaigns/${cid}/maps/${fromMap}/image`);
              body = { ...f, from_map: Number(fromMap), ...size, name: f.name || maps.find((m) => String(m.id) === fromMap)?.title };
            } else body = { ...f, ...file };
            const r = await api.post(`/campaigns/${cid}/battle/maps`, body);
            onDone(r.id);
          })}>{busy ? 'Uploading…' : 'Create'}</button>
        </div>
      </div>
    </Modal>
  );
}

/** The map with grid, fog and tokens. Zoom with the buttons / wheel (Ctrl), pan by scrolling or dragging empty map. */
function Board({ cid, map, tokens, marks, pen, dm, preview, tool, brush, canMove, selected, onSelect, onMove, onFog, onMark, onErase, fog, target, onTarget }) {
  const scroller = useRef(null);
  const board = useRef(null);
  const canvas = useRef(null);
  const [baseW, setBaseW] = useState(800);
  const [zoom, setZoom] = useState(1);
  const [drag, setDrag] = useState(null); // { id, x, y, moved }
  const painting = useRef(null);
  const pan = useRef(null);

  useEffect(() => {
    const el = scroller.current;
    const ro = new ResizeObserver(() => setBaseW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const width = baseW * zoom;
  const height = (width * map.height) / map.width;
  const scale = width / map.width;
  const cell = map.grid > 0 ? map.grid * scale : width / 24;

  // Fog: DM sees it as a dim veil (edges visible); players get it solid.
  const solid = !dm || preview;
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    c.width = map.fog_cols; c.height = map.fog_rows;
    const g = c.getContext('2d');
    const img = g.createImageData(map.fog_cols, map.fog_rows);
    for (let i = 0; i < fog.length; i++) {
      if (fog[i] !== '1') continue;
      img.data.set(solid ? [14, 11, 9, 255] : [0, 0, 0, 150], i * 4);
    }
    g.putImageData(img, 0, 0);
  }, [fog, map.fog_cols, map.fog_rows, solid]);

  const at = (e) => {
    const r = board.current.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const paint = (e) => {
    const p = at(e);
    const cols = map.fog_cols, rows = map.fog_rows;
    const cx = p.x * cols, cy = p.y * rows;
    const arr = painting.current.fog;
    for (let r = Math.max(0, Math.floor(cy - brush)); r <= Math.min(rows - 1, Math.ceil(cy + brush)); r++) {
      for (let c = Math.max(0, Math.floor(cx - brush)); c <= Math.min(cols - 1, Math.ceil(cx + brush)); c++) {
        if ((c + 0.5 - cx) ** 2 + (r + 0.5 - cy) ** 2 <= brush * brush) arr[r * cols + c] = tool === 'cover' ? '1' : '0';
      }
    }
    onFog(arr.join(''), false);
  };

  const fogTool = dm && (tool === 'reveal' || tool === 'cover');
  const busyTool = tool !== 'move'; // any tool but Move: the map takes the pointer (no panning, no token dragging)
  const [stroke, setStroke] = useState(null); // the line being drawn
  const boardDown = (e) => {
    if (tool === 'draw') {
      e.currentTarget.setPointerCapture(e.pointerId);
      setStroke([[at(e).x, at(e).y]]);
    } else if (tool === 'text') {
      const p = at(e);
      // after the click, so the prompt does not swallow the pointer-up
      setTimeout(() => { const t = prompt('Text to write on the map'); if (t?.trim()) onMark({ kind: 'text', text: t.trim(), x: p.x, y: p.y }); }, 0);
    } else if (fogTool) {
      e.currentTarget.setPointerCapture(e.pointerId);
      painting.current = { fog: fog.split('') };
      paint(e);
    } else if (e.pointerType === 'mouse' && e.button === 0) {
      // drag the empty map to pan
      pan.current = { x: e.clientX, y: e.clientY, l: scroller.current.scrollLeft, t: scroller.current.scrollTop };
      e.currentTarget.setPointerCapture(e.pointerId);
      onSelect(null);
    }
  };
  const boardMove = (e) => {
    if (stroke) {
      const p = at(e);
      const [lx, ly] = stroke[stroke.length - 1];
      if (Math.hypot(p.x - lx, p.y - ly) > 0.002) setStroke([...stroke, [p.x, p.y]]);
    } else if (painting.current) paint(e);
    else if (pan.current) {
      scroller.current.scrollLeft = pan.current.l - (e.clientX - pan.current.x);
      scroller.current.scrollTop = pan.current.t - (e.clientY - pan.current.y);
    }
  };
  const boardUp = () => {
    if (stroke) { if (stroke.length > 1) onMark({ kind: 'line', points: stroke }); setStroke(null); }
    if (painting.current) { onFog(painting.current.fog.join(''), true); painting.current = null; }
    pan.current = null;
  };

  const tokDown = (t) => (e) => {
    if (busyTool) return;
    e.stopPropagation();
    onSelect(t.id);
    if (!canMove(t)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ id: t.id, x: t.x, y: t.y, moved: false });
  };
  const tokMove = (e) => { if (drag) { const p = at(e); setDrag({ ...drag, ...p, moved: true }); } };
  const tokUp = () => { if (drag?.moved) onMove(drag.id, drag.x, drag.y); setDrag(null); };

  // The crosshair: where "Place" / "Bring here" put tokens. Drag it, or double-click the map to move it there.
  const [aim, setAim] = useState(null);
  const aimDown = (e) => { if (busyTool) return; e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); setAim(at(e)); };
  const aimMove = (e) => { if (aim) setAim(at(e)); };
  const aimUp = () => { if (aim) onTarget(aim); setAim(null); };
  const aimToView = () => {
    const el = scroller.current;
    onTarget({ x: Math.min(1, Math.max(0, (el.scrollLeft + el.clientWidth / 2) / width)), y: Math.min(1, Math.max(0, (el.scrollTop + el.clientHeight / 2) / height)) });
  };
  const cross = aim || target;

  const zoomBy = (k) => {
    const el = scroller.current;
    const cx = (el.scrollLeft + el.clientWidth / 2) / width, cy = (el.scrollTop + el.clientHeight / 2) / height;
    const z = Math.max(0.5, Math.min(6, zoom * k));
    setZoom(z);
    requestAnimationFrame(() => { el.scrollLeft = cx * baseW * z - el.clientWidth / 2; el.scrollTop = cy * ((baseW * z * map.height) / map.width) - el.clientHeight / 2; });
  };
  useEffect(() => {
    const el = scroller.current;
    const onWheel = (e) => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15); } };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  const gridStyle = map.grid > 0 ? {
    backgroundImage: 'linear-gradient(to right, rgba(255,255,255,.18) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,.18) 1px, transparent 1px)',
    backgroundSize: `${cell}px ${cell}px`,
  } : null;

  return (
    <div className="battle-wrap">
      <div className="battle-zoom">
        <button className="small" onClick={() => zoomBy(1 / 1.25)} title="Zoom out">−</button>
        <button className="small" onClick={() => setZoom(1)} title="Fit width">{Math.round(zoom * 100)}%</button>
        <button className="small" onClick={() => zoomBy(1.25)} title="Zoom in">+</button>
        <button className="small" onClick={aimToView} title="Move the crosshair to the middle of what you see">⌖ Here</button>
      </div>
      <div ref={scroller} className={`battle-scroll ${busyTool ? 'painting' : ''}`}>
        <div ref={board} className="battle-board" style={{ width, height }} onPointerDown={boardDown} onPointerMove={boardMove} onPointerUp={boardUp} onPointerCancel={boardUp}
          onDoubleClick={(e) => { if (!busyTool) onTarget(at(e)); }}>
          <img src={imageUrl(cid, map.id)} alt="" draggable={false} />
          {gridStyle && <div className="battle-layer" style={gridStyle} />}
          <svg className="battle-layer" viewBox={`0 0 ${map.width} ${map.height}`} preserveAspectRatio="none">
            {[...marks, ...(stroke ? [{ id: 'new', kind: 'line', points: stroke, color: pen.color, size: pen.size }] : [])].map((k) => {
              const u = map.width / 300; // one "size" step in map pixels
              const erasable = tool === 'erase' && k.id !== 'new' && (dm || k.mine);
              const ev = erasable ? { style: { pointerEvents: k.kind === 'line' ? 'visibleStroke' : 'visible', cursor: 'pointer' }, onPointerDown: (e) => { e.stopPropagation(); onErase(k.id); } } : {};
              const look = { opacity: k.dm_only ? 0.7 : 0.92, strokeDasharray: k.dm_only && k.kind === 'line' ? `${u * 3} ${u * 2}` : undefined };
              return k.kind === 'line'
                ? <polyline key={k.id} points={k.points.map(([x, y]) => `${x * map.width},${y * map.height}`).join(' ')} fill="none" stroke={k.color} strokeWidth={k.size * u}
                  strokeLinecap="round" strokeLinejoin="round" {...look} {...ev} />
                : <text key={k.id} x={k.x * map.width} y={k.y * map.height} fill={k.color} fontSize={k.size * u * 6} fontWeight="700" textAnchor="middle" dominantBaseline="middle"
                  stroke="#000" strokeWidth={k.size * u * 0.9} paintOrder="stroke" style={{ fontFamily: 'var(--display)' }} {...look} {...ev}>{k.dm_only ? `👁 ${k.text}` : k.text}</text>;
            })}
          </svg>
          <canvas ref={canvas} className="battle-layer battle-fog" style={{ filter: solid ? 'blur(1px)' : 'blur(1.5px)' }} />
          {fogTool && <div className="battle-brush-hint" style={{ width: (brush * 2 * width) / map.fog_cols, height: (brush * 2 * width) / map.fog_cols }} />}
          {tokens.map((t) => {
            const pos = drag?.id === t.id ? drag : t;
            const d = Math.max(18, t.size * cell);
            const dimmed = dm && !preview && (t.hidden || t.in_fog);
            if (dm && preview && (t.hidden || t.in_fog)) return null; // exactly what players get
            return (
              <div key={t.id} className={`token ${t.kind} ${selected === t.id ? 'selected' : ''} ${drag?.id === t.id ? 'dragging' : ''} ${t.down ? 'down' : ''} ${dimmed ? 'veiled' : ''} ${canMove(t) && !busyTool ? 'movable' : ''}`}
                style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%`, width: d, height: d, borderColor: t.kind === 'character' ? t.color : undefined, fontSize: Math.max(9, d * 0.3) }}
                title={`${t.label}${dm && t.kind === 'monster' && t.hp_max ? ` · ${t.hp}/${t.hp_max} HP` : ''}${t.hidden ? ' · hidden from players' : t.in_fog ? ' · in fog (players cannot see it)' : ''}`}
                onPointerDown={tokDown(t)} onPointerMove={tokMove} onPointerUp={tokUp} onPointerCancel={tokUp}>
                {t.kind === 'character' && t.portrait ? <img src={`/api/characters/${t.character_id}/portrait`} alt="" draggable={false} /> : <span>{initials(t.label)}</span>}
                {t.down && <i>💀</i>}
                {dm && !preview && t.kind === 'monster' && t.hp_max > 0 && <b style={{ width: `${Math.max(0, Math.min(100, (t.hp / t.hp_max) * 100))}%` }} />}
                <em className="token-name">{t.label}</em>
              </div>
            );
          })}
          <div className={`crosshair ${busyTool ? 'off' : ''}`} style={{ left: `${cross.x * 100}%`, top: `${cross.y * 100}%` }}
            title="Place / Bring here put tokens here. Drag me, or double-click the map." onPointerDown={aimDown} onPointerMove={aimMove} onPointerUp={aimUp} onPointerCancel={aimUp} />
        </div>
      </div>
    </div>
  );
}

export default function BattlePage() {
  const { campaign } = useApp();
  const cid = campaign?.id;
  const [mapId, setMapId] = useState(null);
  const { state, setState, error, reload } = useBattle(cid, mapId);
  const [tool, setTool] = useState('move');
  const [brush, setBrush] = useState(3);
  const [preview, setPreview] = useState(false);
  const [selected, setSelected] = useState(null);
  const [newMap, setNewMap] = useState(false);
  const [localFog, setLocalFog] = useState(null); // fog being painted / saved: wins over polling
  const [target, setTarget] = useState({ x: 0.5, y: 0.5 }); // the crosshair (yours only)
  const [pen, setPen] = useState({ color: '#ff5252', size: 2, dmOnly: false });
  const [run, , actErr] = useAction();
  const fogSave = useRef(Promise.resolve());

  const dm = state?.role === 'dm';
  const map = state?.map;
  const tokens = state?.tokens || [];
  const fog = localFog ?? map?.fog ?? '';
  useEffect(() => { setLocalFog(null); setSelected(null); setTarget({ x: 0.5, y: 0.5 }); }, [map?.id]);

  const B = `/campaigns/${cid}/battle/maps/${map?.id}`;
  const canMove = (t) => dm || t.kind === 'character';
  const move = (id, x, y) => {
    setState((s) => ({ ...s, tokens: s.tokens.map((t) => (t.id === id ? { ...t, x, y } : t)) }));
    run(async () => { await api.patch(`${B}/tokens/${id}`, { x, y }); await reload(); });
  };
  /** Put a token on the crosshair; if others already stand there, line it up next to them. */
  const place = (body) => run(async () => {
    const others = tokens.filter((t) => !(body.character_id && t.character_id === body.character_id) && !(body.field_id && t.field_id === body.field_id));
    const step = map.grid > 0 ? map.grid / map.width : 1 / 24;
    let x = target.x;
    while (others.some((t) => Math.abs(t.x - x) < step * 0.6 && Math.abs(t.y - target.y) < step * 0.6 * (map.width / map.height))) x += step;
    const r = await api.post(`${B}/tokens`, { ...body, x: Math.min(1, x), y: target.y });
    setSelected(r.id);
    await reload();
  });
  const saveFog = (f, done) => {
    setLocalFog(f);
    if (!done) return;
    // Saves run one after another; the local fog stays until the last one is in.
    fogSave.current = fogSave.current.then(() => api.patch(B, { fog: f })).then(async () => { await reload(); setLocalFog((cur) => (cur === f ? null : cur)); })
      .catch((e) => run(() => Promise.reject(e)));
  };
  const addMark = (mark) => run(async () => {
    await api.post(`${B}/marks`, { ...mark, color: pen.color, size: mark.kind === 'text' ? Math.max(1, pen.size) : pen.size, dm_only: pen.dmOnly });
    await reload();
  });
  const erase = (id) => run(async () => {
    setState((st) => ({ ...st, marks: st.marks.filter((k) => k.id !== id) }));
    await api.del(`${B}/marks/${id}`);
    await reload();
  });
  const patchMap = (body) => run(async () => { await api.patch(B, body); await reload(); });

  const sel = tokens.find((t) => t.id === selected);
  const placedChars = new Set(tokens.filter((t) => t.kind === 'character').map((t) => t.character_id));
  const placedMon = new Set(tokens.filter((t) => t.kind === 'monster').map((t) => t.field_id));
  const gridAcross = map?.grid > 0 ? Math.round(map.width / map.grid) : '';

  if (!cid) return <NeedParty />;
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Battle map</h1>
        {dm && (
          <div className="row">
            {state?.maps?.length > 0 && (
              <select value={map?.id || ''} onChange={(e) => setMapId(Number(e.target.value))} style={{ width: 'auto' }}>
                {state.maps.map((m) => <option key={m.id} value={m.id}>{m.active ? '👁 ' : ''}{m.name}</option>)}
              </select>
            )}
            <button className="primary" onClick={() => setNewMap(true)}>+ New battle map</button>
          </div>
        )}
      </div>
      <ErrorBox error={error || actErr} />
      {state && !map && (
        <div className="empty">{dm ? 'No battle map yet. Upload one (or use one of the party\'s maps) with "+ New battle map".' : 'The DM has not put a battle map on the table yet.'}</div>
      )}
      {map && (
        <div className="battle-layout">
          <Board cid={cid} map={map} tokens={tokens} dm={dm} preview={preview} tool={tool} brush={brush} canMove={canMove}
            selected={selected} onSelect={setSelected} onMove={move} onFog={saveFog} fog={fog} target={target} onTarget={setTarget}
            marks={state.marks || []} pen={pen} onMark={addMark} onErase={erase} />

          <div className="stack battle-side">
            <div className="card stack" style={{ gap: 8 }}>
              <div className="chips">
                {[['move', '✋ Move'], ['draw', '✏️ Draw'], ['text', '🔤 Text'], ['erase', '🧽 Erase'], ...(dm ? [['reveal', '🔦 Reveal'], ['cover', '🌫 Cover']] : [])].map(([k, l]) => (
                  <button key={k} className={`chip ${tool === k ? 'on' : ''}`} onClick={() => setTool(k)}>{l}</button>
                ))}
              </div>
              {(tool === 'reveal' || tool === 'cover') && (
                <label className="small">Brush size <input type="range" min={1} max={12} value={brush} onChange={(e) => setBrush(Number(e.target.value))} /></label>
              )}
              {(tool === 'draw' || tool === 'text') && (
                <>
                  <div className="row" style={{ gap: 6 }}>
                    {['#ff5252', '#ffb020', '#ffe14d', '#4cd964', '#4f9dde', '#b388ff', '#ffffff', '#111111'].map((c) => (
                      <button key={c} className={`swatch ${pen.color === c ? 'on' : ''}`} style={{ background: c }} title={c} onClick={() => setPen({ ...pen, color: c })} />
                    ))}
                  </div>
                  <label className="small">{tool === 'text' ? 'Text size' : 'Pen size'} <input type="range" min={1} max={8} value={pen.size} onChange={(e) => setPen({ ...pen, size: Number(e.target.value) })} /></label>
                  {dm && <label className="inline small"><input type="checkbox" checked={pen.dmOnly} onChange={(e) => setPen({ ...pen, dmOnly: e.target.checked })} /> DM only (players don't see it)</label>}
                  <div className="muted small">{tool === 'draw' ? 'Drag on the map to draw.' : 'Click the map where the text should go.'} Drawings in the fog stay hidden from players.</div>
                </>
              )}
              {tool === 'erase' && <div className="muted small">Click a drawing or text to erase it{dm ? '' : ' (your own)'}.</div>}
              {dm && (state.marks || []).length > 0 && <button className="small danger" onClick={() => confirm('Erase all drawings and text on this map?') && run(async () => { await api.del(`${B}/marks/all`); await reload(); })}>Clear drawings</button>}
            </div>
            {dm && (
              <div className="card stack" style={{ gap: 8 }}>
                <div className="row between">
                  <strong>{map.name}</strong>
                  {map.active ? <span className="badge gold">Players see this</span> : <button className="small primary" onClick={() => patchMap({ active: true })}>Show to players</button>}
                </div>
                <div className="row">
                  <button className="small" onClick={() => confirm('Reveal the whole map to the players?') && saveFog('0'.repeat(fog.length), true)}>Reveal all</button>
                  <button className="small" onClick={() => saveFog('1'.repeat(fog.length), true)}>Cover all</button>
                  <label className="inline small"><input type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} /> Preview as players</label>
                </div>
                <div className="row" style={{ flexWrap: 'nowrap' }}>
                  <label className="small nowrap">Grid squares across</label>
                  <input type="number" min={0} placeholder="off" defaultValue={gridAcross} key={`${map.id}-${map.grid}`} style={{ width: 80 }}
                    onBlur={(e) => { const n = Number(e.target.value); if (String(n || '') !== String(gridAcross)) patchMap({ grid: n > 0 ? map.width / n : 0 }); }} />
                </div>
                <div className="row">
                  <button className="small" onClick={() => { const n = prompt('Battle map name', map.name); if (n) patchMap({ name: n }); }}>Rename</button>
                  {map.active && <button className="small" onClick={() => patchMap({ active: false })}>Hide from players</button>}
                  <button className="small danger" onClick={() => confirm(`Delete the battle map "${map.name}" and its tokens?`) && run(async () => { await api.del(B); setMapId(null); await reload(); })}>Delete</button>
                </div>
              </div>
            )}

            {sel && (
              <div className="card stack" style={{ gap: 6 }}>
                <div className="row between"><strong>{sel.label}</strong><button className="small ghost" onClick={() => setSelected(null)}>✕</button></div>
                {dm && sel.kind === 'monster' && (
                  <>
                    <div className="small">{sel.hp_max ? `${sel.hp} / ${sel.hp_max} HP` : ''}{sel.ac != null ? ` · AC ${sel.ac}` : ''}{sel.conditions ? ` · ${sel.conditions}` : ''}</div>
                    {sel.in_fog && !sel.hidden && <div className="muted small">In the fog: players can't see it.</div>}
                    <label className="inline small"><input type="checkbox" checked={!!sel.hidden} onChange={(e) => run(async () => { await api.patch(`${B}/tokens/${sel.id}`, { hidden: e.target.checked }); await reload(); })} /> Hidden from players</label>
                  </>
                )}
                {dm && (
                  <label className="small">Size (squares)
                    <select value={sel.size} onChange={(e) => run(async () => { await api.patch(`${B}/tokens/${sel.id}`, { size: Number(e.target.value) }); await reload(); })} style={{ width: 'auto', marginLeft: 6 }}>
                      {[0.5, 1, 2, 3, 4].map((n) => <option key={n} value={n}>{n === 0.5 ? 'Tiny' : n}</option>)}
                    </select>
                  </label>
                )}
                {canMove(sel) && <button className="small danger" onClick={() => run(async () => { await api.del(`${B}/tokens/${sel.id}`); setSelected(null); await reload(); })}>Remove from map</button>}
              </div>
            )}

            <div className="card stack" style={{ gap: 6 }}>
              <h3 style={{ margin: 0 }}>Characters</h3>
              <p className="muted small" style={{ margin: 0 }}>Place and drag any party character, also for a friend without a device. <b>Place</b> / <b>Bring here</b> put them on the ⌖ crosshair: drag it, double-click the map, or press "⌖ Here".</p>
              {(state.characters || []).map((c) => (
                <div key={c.id} className="row" style={{ flexWrap: 'nowrap' }}>
                  <span className="dot" style={{ background: c.color }} /><span className="grow">{c.name}</span>
                  <button className="small" onClick={() => place({ character_id: c.id })}>{placedChars.has(c.id) ? 'Bring here' : 'Place'}</button>
                </div>
              ))}
              {!state.characters?.length && <div className="muted small">No characters in this party yet.</div>}
            </div>

            {dm && (
              <div className="card stack" style={{ gap: 6 }}>
                <h3 style={{ margin: 0 }}>Monsters on the field</h3>
                {(state.field || []).map((f) => (
                  <div key={f.id} className="row" style={{ flexWrap: 'nowrap' }}>
                    <span className="grow">{f.name} <span className="muted small">{f.hp}/{f.hp_max}</span></span>
                    <button className="small" onClick={() => place({ field_id: f.id })}>{placedMon.has(f.id) ? 'Bring here' : 'Place'}</button>
                  </div>
                ))}
                {!state.field?.length && <div className="muted small">Add monsters in the Monsters tab first.</div>}
                <p className="muted small" style={{ margin: 0 }}>Monsters inside the fog (or marked hidden) are not sent to the players at all.</p>
              </div>
            )}
          </div>
        </div>
      )}
      {newMap && <NewMapModal cid={cid} onClose={() => setNewMap(false)} onDone={(id) => { setNewMap(false); setMapId(id); reload(); }} />}
    </div>
  );
}
