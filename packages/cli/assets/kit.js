(() => {
  if (window.IUI) return;

  const cfg = window.__IUI_CONFIG__ || {
    v: 1,
    session: 'local',
    round: 1,
    title: '',
    apiBase: '',
    directBase: '',
    relayBase: '',
    token: '',
    machineId: '',
    fullUrl: '',
  };

  /* ---------- Utilities ---------- */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function onReady(fn) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', fn, { once: true });
    } else {
      fn();
    }
  }

  function hashString(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function deepClone(val) {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    if (val instanceof Blob || val instanceof HTMLCanvasElement) return val;
    if (Array.isArray(val)) return val.map(deepClone);
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = deepClone(v);
    return out;
  }

  function isEmptyValue(val) {
    if (val === null || val === undefined || val === '') return true;
    if (Array.isArray(val)) return val.length === 0;
    if (typeof val === 'object') {
      if (val instanceof Blob || val instanceof HTMLCanvasElement) return false;
      const entries = Object.entries(val);
      if (entries.length === 0) return true;
      return entries.every(([, v]) => isEmptyValue(v));
    }
    return false;
  }

  function parseShortOptions(str) {
    if (!str) return [];
    return str
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(part => {
        const eq = part.indexOf('=');
        if (eq > 0) {
          return { value: part.slice(0, eq).trim(), label: part.slice(eq + 1).trim() };
        }
        return { value: part, label: part };
      });
  }

  function formatTime(iso) {
    try {
      // Browser-inlined script (Safari lacks native Temporal): Date formats local HH:MM cleanly.
      // biome-ignore lint/plugin/no-date: browser-only HH:MM formatting inside inlined iframe script
      const d = new Date(iso);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      return '';
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read blob'));
      reader.readAsDataURL(blob);
    });
  }

  async function serializeForWire(node) {
    if (node instanceof HTMLCanvasElement) {
      return node.toDataURL('image/png');
    }
    if (node instanceof Blob) {
      return blobToDataUrl(node);
    }
    if (Array.isArray(node)) {
      const out = [];
      for (const item of node) out.push(await serializeForWire(item));
      return out;
    }
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = await serializeForWire(v);
      }
      return out;
    }
    return node;
  }

  function stripBinariesForDraft(node) {
    if (node instanceof HTMLCanvasElement || node instanceof Blob) return null;
    if (Array.isArray(node)) return node.map(stripBinariesForDraft);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = stripBinariesForDraft(v);
      return out;
    }
    return node;
  }

  function stripImagesForCopy(node, tracker) {
    if (node instanceof HTMLCanvasElement || node instanceof Blob) {
      tracker.stripped = true;
      return null;
    }
    if (typeof node === 'string' && node.startsWith('data:image/')) {
      tracker.stripped = true;
      return null;
    }
    if (Array.isArray(node)) return node.map(x => stripImagesForCopy(x, tracker));
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = stripImagesForCopy(v, tracker);
      return out;
    }
    return node;
  }

  function downscaleImageDataUrl(dataUrl, maxDim = 2048) {
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        if (!w || !h || (w <= maxDim && h <= maxDim && dataUrl.length < 2_500_000)) {
          resolve(dataUrl);
          return;
        }
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const c = document.createElement('canvas');
        c.width = cw;
        c.height = ch;
        c.getContext('2d').drawImage(img, 0, 0, cw, ch);
        const png = c.toDataURL('image/png');
        if (png.length < 3_500_000) {
          resolve(png);
        } else {
          resolve(c.toDataURL('image/jpeg', 0.85));
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  /* ---------- Runtime State ---------- */
  const fields = new Map(); // name -> FieldRecord
  const displayComponents = []; // display-only components without name
  const adHocValues = Object.create(null); // IUI.set() without field registration
  const adHocTouched = new Set(); // ad-hoc keys touched (locally or from draft)
  const notes = Object.create(null); // name or name.subKey -> string
  const dirtyFields = new Set(); // fields with unsaved edits in THIS tab (separate from rec.touched!)
  const dirtyAdHoc = new Set(); // ad-hoc keys with unsaved edits in THIS tab
  const dirtyNotes = new Set(); // note keys with unsaved edits in THIS tab
  const internalState = Object.create(null); // name -> draft-only internal state
  const definedTags = new Set();
  const changeListeners = new Set();
  const hydrateListeners = new Set();
  const statusListeners = new Set();
  const devErrors = [];

  let message = '';
  let dirtyMessage = false;
  let serverRev = 0; // last revision acknowledged by server
  let localSeq = 0; // monotonic local edit counter
  let ackedLocalSeq = 0; // localSeq last successfully saved to server
  let hydratedOnce = false;
  let hasUserInteraction = false;
  let lastHydratePayload = null;
  const markTrustedInteraction = ev => {
    if (ev && ev.isTrusted) hasUserInteraction = true;
  };
  for (const eventName of ['pointerdown', 'keydown', 'click', 'submit', 'input']) {
    window.addEventListener(eventName, markTrustedInteraction, { capture: true, passive: true });
  }
  let isSilentPhase = false;
  let lastAppliedLock = null;
  let customSubmitLabel = null;
  let draftTimer = null;
  let slowSubmitTimer = null;
  let showSubmittingBanner = false;
  let copiedNoticeTimer = null;
  let showCopiedNotice = false;
  let systemBarEl = null;
  let systemMsgEl = null;
  let systemActionsEl = null;
  let copyDrawerEl = null;
  let copyTextareaEl = null;
  let lastSystemBarKey = '';
  let activeTransport = null; // { kind: 'local' | 'direct' | 'relay', base: string }
  let inFlightProbe = null;
  const assetObjectUrls = new Map(); // 'iui-asset://<round>/<file>' -> blob URL
  const assetObjectUrlPromises = new Map(); // 'iui-asset://<round>/<file>' -> Promise<string>

  const status = {
    conn: 'connecting', // 'connecting' | 'connected' | 'disconnected' | 'never-connected' | 'wrong-machine' | 'host-offline'
    transportKind: null, // 'local' | 'direct' | 'relay' | 'native' | null
    everConnected: false,
    online: false,
    roundStatus: 'open', // 'open' | 'submitted' | 'superseded'
    latestRound: cfg.round || 1,
    submittedAt: null,
    notified: false,
    draftState: '',
    error: '',
    submitting: false,
    forceSubmitPending: false,
  };

  function isLocked() {
    return status.roundStatus === 'submitted' || status.roundStatus === 'superseded';
  }

  function hasUnsavedLocalEdits() {
    return localSeq > ackedLocalSeq;
  }

  function getStatusSnapshot() {
    return {
      conn: status.conn,
      transport: status.transportKind,
      roundStatus: status.roundStatus,
      locked: isLocked(),
      submitting: status.submitting,
      draftState: status.draftState,
      error: status.error,
      submittedAt: status.submittedAt,
      notified: status.notified,
      latestRound: status.latestRound,
    };
  }

  function reportDevError(msg) {
    // biome-ignore lint/suspicious/noConsole: surfaces validation errors in html_preview console
    console.error(`[iui] ${msg}`);
    if (!devErrors.includes(msg)) devErrors.push(msg);
    renderDevErrors();
  }

  function renderDevErrors() {
    const root = document.getElementById('iui-root') || document.body;
    if (!root || devErrors.length === 0) return;
    let strip = root.querySelector(':scope > .ui-dev-errors');
    if (!strip) {
      strip = el('div', 'ui-dev-errors');
      root.prepend(strip);
    }
    strip.textContent = `iui validation error:\n• ${devErrors.join('\n• ')}`;
  }

  function buildAnswersSnapshot() {
    const answers = {};
    const untouched = [];
    const touched = [];

    for (const [name, rec] of fields.entries()) {
      if (rec.value !== undefined) {
        answers[name] = rec.value;
      }
      if (rec.touched) {
        touched.push(name);
      } else if (rec.value !== undefined && rec.value !== null) {
        untouched.push(name);
      }
    }
    for (const [name, val] of Object.entries(adHocValues)) {
      if (!fields.has(name) && val !== undefined) {
        answers[name] = val;
        if (adHocTouched.has(name)) {
          touched.push(name);
        } else {
          untouched.push(name);
        }
      }
    }

    const cleanNotes = {};
    for (const [k, v] of Object.entries(notes)) {
      if (typeof v === 'string' && v.trim() !== '') {
        cleanNotes[k] = v.trim();
      }
    }

    return {
      v: 1,
      session: cfg.session,
      round: cfg.round,
      answers,
      notes: cleanNotes,
      message: message.trim(),
      touched,
      untouched,
    };
  }

  function emitChange(changedName) {
    const snap = buildAnswersSnapshot();
    const val = changedName ? snap.answers[changedName] : undefined;
    for (const fn of changeListeners) {
      try {
        fn({ name: changedName || null, value: val, state: snap });
      } catch (err) {
        // biome-ignore lint/suspicious/noConsole: surfaces extension listener failures during preview
        console.error('[iui] change listener error:', err);
      }
    }
  }

  function emitHydrate({ fromDraft, fromPrevRound }) {
    const snap = buildAnswersSnapshot();
    lastHydratePayload = {
      answers: deepClone(snap.answers),
      notes: { ...snap.notes },
      message: snap.message,
      status: status.roundStatus,
      locked: isLocked(),
      fromDraft: Boolean(fromDraft),
      fromPrevRound: Boolean(fromPrevRound),
    };
    const prevSilent = isSilentPhase;
    isSilentPhase = true;
    try {
      for (const fn of hydrateListeners) {
        try {
          fn(deepClone(lastHydratePayload));
        } catch (err) {
          // biome-ignore lint/suspicious/noConsole: surfaces extension listener failures during preview
          console.error('[iui] hydrate listener error:', err);
        }
      }
    } finally {
      isSilentPhase = prevSilent;
    }
  }

  function emitStatus() {
    const root = document.getElementById('iui-root');
    if (root) root.dataset.iuiStatus = status.roundStatus;
    renderSystemBar();
    const copy = getStatusSnapshot();
    for (const fn of statusListeners) {
      try {
        fn(copy);
      } catch (err) {
        // biome-ignore lint/suspicious/noConsole: surfaces extension listener failures during preview
        console.error('[iui] status listener error:', err);
      }
    }
  }

  function applyLockState(force = false) {
    const locked = isLocked();
    if (!force && lastAppliedLock === locked) return;
    lastAppliedLock = locked;
    for (const rec of fields.values()) {
      if (rec.noteInput) rec.noteInput.disabled = locked;
      if (typeof rec.onLock === 'function') {
        try {
          rec.onLock(locked);
        } catch {}
      }
    }
    for (const comp of displayComponents) {
      if (typeof comp.onLock === 'function') {
        try {
          comp.onLock(locked);
        } catch {}
      }
    }
  }

  /* ---------- Network & Draft Sync ---------- */
  function transportCandidates() {
    const list = [];
    if (cfg.apiBase) {
      list.push({ kind: 'local', base: cfg.apiBase.replace(/\/+$/, ''), timeoutMs: 700 });
    }
    if (cfg.directBase) {
      list.push({ kind: 'direct', base: cfg.directBase.replace(/\/+$/, ''), timeoutMs: 2500 });
    }
    if (cfg.relayBase) {
      list.push({ kind: 'relay', base: cfg.relayBase.replace(/\/+$/, ''), timeoutMs: 4500 });
    }
    return list;
  }

  function transportUrl(subpath, transport = activeTransport) {
    if (!transport || !transport.base || !cfg.token) return null;
    return `${transport.base}${subpath}`;
  }

  function roundPath(action, roundNum = cfg.round) {
    return `/sessions/${encodeURIComponent(cfg.session)}/rounds/${roundNum}/${action}`;
  }

  function isAcceptedHealth(data) {
    return Boolean(data && data.ok === true && data.service === 'iui-for-t3code');
  }

  async function probeCandidate(cand, allowRetry = true) {
    const q = cfg.machineId ? `?machineId=${encodeURIComponent(cfg.machineId)}` : '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cand.timeoutMs);
    try {
      const res = await fetch(`${cand.base}/health${q}`, { signal: controller.signal });
      const data = await res.json().catch(() => null);
      if (res.status === 503 && data && data.retryable === true && allowRetry) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        return probeCandidate(cand, false);
      }
      if (res.status === 503 && data && data.offline === true) {
        return { outcome: 'host-offline' };
      }
      if (!res.ok || !isAcceptedHealth(data)) {
        return { outcome: 'unreachable' };
      }
      if (cfg.machineId && data.machineMatch === false) {
        return { outcome: 'wrong-machine' };
      }
      return { outcome: 'ok', transport: cand };
    } catch {
      return { outcome: 'unreachable' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveAssetDisplayUrl(ref) {
    if (!ref || typeof ref !== 'string') return '';
    if (!ref.startsWith('iui-asset://')) return ref;
    const cached = assetObjectUrls.get(ref);
    if (cached) return cached;
    const pending = assetObjectUrlPromises.get(ref);
    if (pending) return pending;
    const match = /^iui-asset:\/\/(\d+)\/([^/?#]+)$/.exec(ref);
    if (!match || !activeTransport || !cfg.token) return '';
    const refRound = Number(match[1]);
    const file = decodeURIComponent(match[2]);
    const url = transportUrl(
      `/sessions/${encodeURIComponent(cfg.session)}/rounds/${refRound}/assets/${encodeURIComponent(file)}`,
    );
    if (!url) return '';
    const task = (async () => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: JSON.stringify({ token: cfg.token }),
        });
        if (!res.ok) return '';
        const blob = await res.blob();
        const objUrl = URL.createObjectURL(blob);
        assetObjectUrls.set(ref, objUrl);
        return objUrl;
      } catch {
        return '';
      } finally {
        assetObjectUrlPromises.delete(ref);
      }
    })();
    assetObjectUrlPromises.set(ref, task);
    return task;
  }

  function buildDraftPayload(forPageHide = false) {
    const snap = buildAnswersSnapshot();
    const payload = {
      token: cfg.token,
      baseRev: serverRev,
      answers: stripBinariesForDraft(snap.answers),
      notes: snap.notes,
      message: snap.message,
      touched: snap.touched,
      untouched: snap.untouched,
      internal: Object.keys(internalState).length > 0 ? internalState : undefined,
    };
    if (forPageHide) {
      payload.forceMerge = true;
      payload.dirtyFields = [...dirtyFields, ...dirtyAdHoc];
      payload.dirtyNotes = [...dirtyNotes];
      payload.dirtyMessage = dirtyMessage;
    }
    return payload;
  }

  function scheduleDraft() {
    if (isSilentPhase || isLocked()) return;
    localSeq += 1;
    status.forceSubmitPending = false;
    status.error = '';

    if (!hydratedOnce || !status.online) {
      status.draftState = 'Unsaved changes';
      emitStatus();
      return;
    }

    const url = transportUrl(roundPath('draft'));
    if (!url) return;

    if (draftTimer) clearTimeout(draftTimer);
    status.draftState = 'Saving…';
    emitStatus();

    const seqToSave = localSeq;
    draftTimer = setTimeout(() => {
      draftTimer = null;
      void flushDraft(seqToSave, false, false);
    }, 300);
  }

  async function flushDraft(seqAtStart = localSeq, keepalive = false, isRetryAfterStale = false) {
    if (!status.online || isLocked()) return false;
    const url = transportUrl(roundPath('draft'));
    if (!url) return false;

    const payload = buildDraftPayload(keepalive);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify(payload),
        keepalive,
      });

      if (res.status === 503) {
        const d = await res.json().catch(() => ({}));
        if (d.offline) {
          markHostOffline();
          return false;
        }
      }

      if (res.status === 409) {
        const data = await res.json().catch(() => ({}));
        status.draftState = '';
        const refreshed = await probeAndHydrate();
        if (!refreshed) {
          if (data.status === 'superseded') {
            status.roundStatus = 'superseded';
            status.latestRound = data.latestRound || status.latestRound;
            applyLockState();
          } else if (data.status === 'submitted') {
            status.roundStatus = 'submitted';
            applyLockState();
          }
          emitStatus();
        }
        return false;
      }

      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        status.draftState = 'Save failed';
        if (d.error) status.error = d.error;
        emitStatus();
        return false;
      }

      const data = await res.json().catch(() => ({}));
      if (data.stale) {
        serverRev = Number(data.rev || serverRev);
        if (data.draft) {
          mergeServerDraftIntoUntouched(data.draft);
          emitHydrate({ fromDraft: true, fromPrevRound: false });
        }
        if (!isRetryAfterStale && !keepalive) {
          status.draftState = 'Syncing…';
          emitStatus();
          return flushDraft(localSeq, false, true);
        }
        status.draftState = 'Unsaved changes';
        emitStatus();
        return false;
      }

      serverRev = Number(data.rev || serverRev);
      ackedLocalSeq = Math.max(ackedLocalSeq, seqAtStart);
      if (!hasUnsavedLocalEdits()) {
        dirtyFields.clear();
        dirtyAdHoc.clear();
        dirtyNotes.clear();
        dirtyMessage = false;
      }
      status.draftState = hasUnsavedLocalEdits() ? 'Saving…' : 'Draft saved';
      emitStatus();
      return true;
    } catch {
      if (lastHydratePayload === null) emitHydrate({ fromDraft: false, fromPrevRound: false });
      markConnectionLost();
      return false;
    }
  }

  function markHostOffline() {
    status.online = false;
    status.conn = status.everConnected ? 'disconnected' : 'host-offline';
    emitStatus();
  }

  function markConnectionLost() {
    status.online = false;
    if (status.everConnected) {
      status.conn = 'disconnected';
    } else if (status.conn === 'connecting') {
      status.conn = 'never-connected';
    }
    emitStatus();
  }

  function probeAndHydrate() {
    if (inFlightProbe) return inFlightProbe;
    inFlightProbe = runProbeAndHydrate().finally(() => {
      inFlightProbe = null;
    });
    return inFlightProbe;
  }

  async function runProbeAndHydrate() {
    const candidates = transportCandidates();
    if (candidates.length === 0 || !cfg.token) {
      status.conn = 'never-connected';
      status.online = false;
      if (lastHydratePayload === null) {
        emitHydrate({ fromDraft: false, fromPrevRound: false });
      }
      emitStatus();
      return false;
    }

    let chosen = null;
    let sawHostOffline = false;
    let sawWrongMachine = false;

    for (const cand of candidates) {
      const probe = await probeCandidate(cand);
      if (probe.outcome === 'ok') {
        chosen = probe.transport;
        break;
      }
      if (probe.outcome === 'host-offline') {
        sawHostOffline = true;
      } else if (probe.outcome === 'wrong-machine') {
        sawWrongMachine = true;
      }
    }

    if (!chosen) {
      activeTransport = null;
      status.online = false;
      if (sawHostOffline) {
        status.conn = status.everConnected ? 'disconnected' : 'host-offline';
      } else if (sawWrongMachine) {
        status.conn = 'wrong-machine';
      } else {
        status.conn = status.everConnected ? 'disconnected' : 'never-connected';
      }
      if (lastHydratePayload === null) {
        emitHydrate({ fromDraft: false, fromPrevRound: false });
      }
      emitStatus();
      return false;
    }

    activeTransport = chosen;
    status.transportKind = chosen.kind;

    try {
      const stateUrl = transportUrl(roundPath('state'), chosen);
      if (!stateUrl) {
        if (lastHydratePayload === null) emitHydrate({ fromDraft: false, fromPrevRound: false });
        markConnectionLost();
        return false;
      }
      let sRes = await fetch(stateUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ token: cfg.token }),
      });
      if (sRes.status === 503) {
        const d = await sRes.json().catch(() => ({}));
        if (d.retryable === true) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          sRes = await fetch(stateUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
            body: JSON.stringify({ token: cfg.token }),
          });
        } else if (d.offline) {
          if (lastHydratePayload === null) emitHydrate({ fromDraft: false, fromPrevRound: false });
          markHostOffline();
          return false;
        }
      }
      if (sRes.status === 503) {
        const d = await sRes.json().catch(() => ({}));
        if (d.offline) {
          if (lastHydratePayload === null) emitHydrate({ fromDraft: false, fromPrevRound: false });
          markHostOffline();
          return false;
        }
      }
      if (!sRes.ok) {
        status.online = false;
        status.conn = status.everConnected ? 'disconnected' : 'never-connected';
        if (lastHydratePayload === null) {
          emitHydrate({ fromDraft: false, fromPrevRound: false });
        }
        emitStatus();
        return false;
      }
      const data = await sRes.json();
      const wasFirstHydrate = !hydratedOnce;
      hydratedOnce = true;
      status.everConnected = true;
      status.online = true;
      status.conn = 'connected';
      status.error = '';
      status.roundStatus = data.status || 'open';
      status.latestRound = data.latestRound || cfg.round;
      status.submittedAt = data.submittedAt || null;
      status.notified = Boolean(data.notified);

      const hydrateInfo = applyServerState(data, !wasFirstHydrate);
      applyLockState(wasFirstHydrate);

      if (status.roundStatus === 'open') {
        if (hasUnsavedLocalEdits()) {
          status.draftState = 'Saving…';
          if (wasFirstHydrate || hydrateInfo.didApply) emitHydrate(hydrateInfo);
          emitChange(null);
          emitStatus();
          await flushDraft(localSeq, false, false);
          return true;
        }
        status.draftState = data.draft ? 'Draft saved' : '';
      } else {
        status.draftState = '';
      }

      if (wasFirstHydrate || hydrateInfo.didApply) emitHydrate(hydrateInfo);
      emitChange(null);
      emitStatus();
      return true;
    } catch {
      if (lastHydratePayload === null) emitHydrate({ fromDraft: false, fromPrevRound: false });
      markConnectionLost();
      return false;
    }
  }

  function isNoteKeyKnown(noteKey) {
    if (fields.has(noteKey) || Object.hasOwn(adHocValues, noteKey)) return true;
    const dot = noteKey.indexOf('.');
    if (dot > 0) {
      const rootKey = noteKey.slice(0, dot);
      if (fields.has(rootKey) || Object.hasOwn(adHocValues, rootKey)) return true;
    }
    return false;
  }

  function applyNotesFromServer(serverNotes, clearMissing, includeAllKeys = false) {
    if (clearMissing) {
      for (const k of Object.keys(notes)) {
        if (!dirtyNotes.has(k) && (!serverNotes || !Object.hasOwn(serverNotes, k))) {
          delete notes[k];
          const rec = fields.get(k);
          if (rec && rec.noteInput) rec.noteInput.value = '';
        }
      }
    }
    if (serverNotes && typeof serverNotes === 'object') {
      for (const [k, v] of Object.entries(serverNotes)) {
        if (!dirtyNotes.has(k) && (includeAllKeys || isNoteKeyKnown(k))) {
          notes[k] = v;
        }
      }
    }
  }

  function mergeServerDraftIntoUntouched(draft) {
    const prevSilent = isSilentPhase;
    isSilentPhase = true;
    try {
      const draftTouched = new Set(Array.isArray(draft.touched) ? draft.touched : []);
      applyNotesFromServer(draft.notes, true, true);
      if (typeof draft.message === 'string' && !dirtyMessage) {
        message = draft.message;
      }
      for (const [name, rec] of fields.entries()) {
        if (rec.noteInput && !dirtyNotes.has(name)) {
          rec.noteInput.value = notes[name] || '';
        }
        if (dirtyFields.has(name)) continue;
        const hasVal = draft.answers && Object.hasOwn(draft.answers, name);
        const hasInt = draft.internal && Object.hasOwn(draft.internal, name);
        if (hasVal || hasInt) {
          const val = hasVal ? draft.answers[name] : undefined;
          const intVal = hasInt ? draft.internal[name] : undefined;
          if (intVal !== undefined) {
            internalState[name] = intVal;
          } else {
            delete internalState[name];
          }
          rec.value = val;
          rec.touched = draftTouched.has(name);
          if (typeof rec.restore === 'function') {
            rec.restore(val, {
              fromDraft: true,
              fromPrevRound: false,
              internal: intVal,
              notes: collectFieldNotes(name),
            });
          }
        }
      }
      if (draft.answers) {
        for (const k of Object.keys(adHocValues)) {
          if (!fields.has(k) && !dirtyAdHoc.has(k) && !Object.hasOwn(draft.answers, k)) {
            delete adHocValues[k];
            adHocTouched.delete(k);
          }
        }
        for (const [k, v] of Object.entries(draft.answers)) {
          if (!fields.has(k) && !dirtyAdHoc.has(k)) {
            adHocValues[k] = v;
            if (draftTouched.has(k)) adHocTouched.add(k);
          }
        }
      }
    } finally {
      isSilentPhase = prevSilent;
    }
  }

  function applyServerState(data, isReconnect) {
    const incomingRev = Number(data.draft?.rev || 0);
    if (isReconnect && status.roundStatus === 'open' && incomingRev <= serverRev) {
      return { didApply: false, fromDraft: false, fromPrevRound: false };
    }

    const prevSilent = isSilentPhase;
    isSilentPhase = true;
    try {
      if (data.status === 'submitted' && data.result) {
        const res = data.result;
        for (const k of Object.keys(notes)) delete notes[k];
        if (res.notes && typeof res.notes === 'object') {
          for (const [k, v] of Object.entries(res.notes)) notes[k] = v;
        }
        message = typeof res.message === 'string' ? res.message : '';
        const resAnswers = res.answers || {};
        const intMap = data.submittedInternal || {};
        restoreFieldsFrom(resAnswers, {
          fromDraft: true,
          fromPrevRound: false,
          touchedSet: new Set(Object.keys(resAnswers)),
          internalMap: intMap,
          skipLocallyTouched: false,
        });
        for (const [k, v] of Object.entries(resAnswers)) {
          if (!fields.has(k)) {
            adHocValues[k] = v;
            adHocTouched.add(k);
          }
        }
        serverRev = Math.max(serverRev, incomingRev);
        return { didApply: true, fromDraft: true, fromPrevRound: false };
      }

      const draft = data.draft || null;
      const draftTouched = new Set(Array.isArray(draft?.touched) ? draft.touched : []);
      let carriedFromPrev = false;

      if (draft && typeof draft.message === 'string' && !dirtyMessage) {
        message = draft.message;
      }

      if (draft && draft.answers) {
        for (const k of Object.keys(adHocValues)) {
          if (!fields.has(k) && !dirtyAdHoc.has(k) && !Object.hasOwn(draft.answers, k)) {
            delete adHocValues[k];
            adHocTouched.delete(k);
          }
        }
        for (const [k, v] of Object.entries(draft.answers)) {
          if (!fields.has(k) && !dirtyAdHoc.has(k)) {
            adHocValues[k] = v;
            if (draftTouched.has(k)) adHocTouched.add(k);
          }
        }
      } else if (cfg.round > 1 && data.prevAnswers && typeof data.prevAnswers === 'object') {
        for (const [k, v] of Object.entries(data.prevAnswers)) {
          if (!fields.has(k) && !dirtyAdHoc.has(k) && !Object.hasOwn(adHocValues, k)) {
            adHocValues[k] = deepClone(v);
            carriedFromPrev = true;
          }
        }
      }

      // Notes hydration:
      // - If current round has a draft, its notes are authoritative (including server-side deletions!).
      // - Only fall back to prevNotes when NO draft exists yet, and only for known fields/ad-hoc keys.
      if (draft) {
        applyNotesFromServer(draft.notes, true, true);
      } else if (cfg.round > 1 && data.prevNotes && typeof data.prevNotes === 'object') {
        for (const [k, v] of Object.entries(data.prevNotes)) {
          if (!dirtyNotes.has(k) && isNoteKeyKnown(k) && notes[k] === undefined) {
            notes[k] = v;
            carriedFromPrev = true;
          }
        }
      }

      // Restore precedence per field:
      // 1. Unsaved local edits in THIS tab (dirtyFields) -> keep!
      // 2. This round's draft
      // 3. Explicit `value` attribute in the new HTML (already mounted, stays untouched)
      // 4. Previous round's answer (untouched; also store prevInternal in internalState!)
      // 5. Empty
      for (const [name, rec] of fields.entries()) {
        if (rec.noteInput && !dirtyNotes.has(name)) {
          rec.noteInput.value = notes[name] || '';
        }
        if (dirtyFields.has(name)) continue;

        const hasDraftVal = draft && draft.answers && Object.hasOwn(draft.answers, name);
        const hasDraftInternal = draft && draft.internal && Object.hasOwn(draft.internal, name);

        if (hasDraftVal || hasDraftInternal) {
          const val = hasDraftVal ? draft.answers[name] : undefined;
          const intVal = hasDraftInternal ? draft.internal[name] : undefined;
          if (intVal !== undefined) {
            internalState[name] = intVal;
          } else {
            delete internalState[name];
          }
          rec.value = val;
          rec.touched = draftTouched.has(name);
          if (typeof rec.restore === 'function') {
            rec.restore(val, {
              fromDraft: true,
              fromPrevRound: false,
              internal: intVal,
              notes: collectFieldNotes(name),
            });
          }
        } else if (rec.hasExplicitValue) {
          // Keep explicit HTML `value`, stays untouched
        } else if (
          cfg.round > 1 &&
          ((data.prevAnswers && Object.hasOwn(data.prevAnswers, name)) ||
            (data.prevInternal && Object.hasOwn(data.prevInternal, name)))
        ) {
          carriedFromPrev = true;
          const prevVal = data.prevAnswers ? data.prevAnswers[name] : undefined;
          const prevInt = data.prevInternal?.[name];
          if (prevInt !== undefined) internalState[name] = deepClone(prevInt);
          rec.value = prevVal;
          rec.touched = false;
          if (typeof rec.restore === 'function') {
            rec.restore(prevVal, {
              fromDraft: false,
              fromPrevRound: true,
              internal: prevInt,
              notes: collectFieldNotes(name),
            });
          }
        }
      }

      serverRev = Math.max(serverRev, incomingRev);
      return { didApply: true, fromDraft: Boolean(draft), fromPrevRound: carriedFromPrev };
    } finally {
      isSilentPhase = prevSilent;
    }
  }

  function restoreFieldsFrom(answersObj, opts) {
    for (const [name, rec] of fields.entries()) {
      if (opts.skipLocallyTouched && rec.touched) continue;
      if (rec.noteInput && notes[name] !== undefined) {
        rec.noteInput.value = notes[name];
      }
      const hasVal = Object.hasOwn(answersObj, name);
      const intVal = opts.internalMap?.[name];
      if (intVal !== undefined) internalState[name] = deepClone(intVal);
      if (hasVal || intVal !== undefined) {
        const val = hasVal ? answersObj[name] : undefined;
        rec.value = val;
        rec.touched = opts.touchedSet.has(name);
        if (typeof rec.restore === 'function') {
          rec.restore(val, {
            fromDraft: opts.fromDraft,
            fromPrevRound: opts.fromPrevRound,
            internal: intVal,
            notes: collectFieldNotes(name),
          });
        }
      }
    }
  }

  function collectFieldNotes(name) {
    const out = {};
    const prefix = `${name}.`;
    for (const [k, v] of Object.entries(notes)) {
      if (k === name) {
        out[''] = v;
      } else if (k.startsWith(prefix)) {
        out[k.slice(prefix.length)] = v;
      }
    }
    return out;
  }

  /* ---------- Auto-Injected Sticky Top System Bar ---------- */
  function ensureSystemBar() {
    if (systemBarEl) return;
    const root = document.getElementById('iui-root') || document.body;
    if (!root) return;

    systemBarEl = el('div', 'iui-system-bar');
    systemBarEl.hidden = true;
    systemBarEl.setAttribute('role', 'status');
    systemBarEl.setAttribute('aria-live', 'polite');
    systemMsgEl = el('div', 'iui-system-msg');
    systemActionsEl = el('div', 'iui-system-actions');
    systemBarEl.append(systemMsgEl, systemActionsEl);

    copyDrawerEl = el('div', 'iui-copy-drawer');
    copyDrawerEl.hidden = true;
    const drawerHead = el('div', 'ui-submit-bar');
    drawerHead.appendChild(
      el('span', 'ui-muted', 'Press ⌘C / Ctrl+C to copy, then paste into chat:'),
    );
    const closeDrawerBtn = el('button', 'ui-btn ui-btn-sm ui-btn-ghost', 'Close');
    closeDrawerBtn.type = 'button';
    closeDrawerBtn.addEventListener('click', () => {
      copyDrawerEl.hidden = true;
    });
    drawerHead.appendChild(closeDrawerBtn);
    copyTextareaEl = el('textarea', 'ui-textarea');
    copyTextareaEl.readOnly = true;
    copyDrawerEl.append(drawerHead, copyTextareaEl);

    const devStrip = root.querySelector(':scope > .ui-dev-errors');
    if (devStrip && devStrip.nextSibling) {
      root.insertBefore(systemBarEl, devStrip.nextSibling);
      root.insertBefore(copyDrawerEl, systemBarEl.nextSibling);
    } else if (devStrip) {
      root.append(systemBarEl, copyDrawerEl);
    } else {
      root.prepend(systemBarEl, copyDrawerEl);
    }
  }

  function hasNativeT3Submit() {
    return Boolean(window.t3 && typeof window.t3.submit === 'function');
  }

  function canSubmitViaNativeT3() {
    if (!hasNativeT3Submit()) return false;
    for (const rec of fields.values()) {
      if (typeof rec.hasBinaryData === 'function' && rec.hasBinaryData()) return false;
    }
    const { text, hadImages } = buildCopyText();
    return !hadImages && text.length <= 15000;
  }

  async function doCopyAnswers(feedbackBtn) {
    ensureSystemBar();
    const { text } = buildCopyText();
    const prevFocus = document.activeElement;
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {}
    }
    if (!copied && copyTextareaEl && copyDrawerEl) {
      try {
        copyTextareaEl.value = text;
        copyDrawerEl.hidden = false;
        copyTextareaEl.focus({ preventScroll: true });
        copyTextareaEl.select();
        copied = document.execCommand('copy');
      } catch {}
    }
    if (copied) {
      if (copyDrawerEl) copyDrawerEl.hidden = true;
      if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
        try {
          prevFocus.focus({ preventScroll: true });
        } catch {}
      }
      if (feedbackBtn) {
        const prevLabel = feedbackBtn.textContent;
        feedbackBtn.textContent = 'Copied!';
        setTimeout(() => {
          if (feedbackBtn.isConnected) feedbackBtn.textContent = prevLabel;
        }, 1800);
      } else {
        showCopiedNotice = true;
        if (copiedNoticeTimer) clearTimeout(copiedNoticeTimer);
        copiedNoticeTimer = setTimeout(() => {
          copiedNoticeTimer = null;
          showCopiedNotice = false;
          emitStatus();
        }, 2200);
        emitStatus();
      }
      return true;
    }
    if (copyTextareaEl && copyDrawerEl) {
      copyTextareaEl.value = text;
      copyDrawerEl.hidden = false;
      copyTextareaEl.focus();
      copyTextareaEl.select();
    }
    return false;
  }

  function renderSystemBar() {
    ensureSystemBar();
    if (!systemBarEl || !systemMsgEl || !systemActionsEl) return;

    let barKind = '';
    let dotKind = '';
    let textParts = null; // [{ strong?: boolean, text: string }]
    let actions = []; // [{ label, primary?, onClick }]

    if (status.roundStatus === 'superseded') {
      barKind = 'is-warn';
      dotKind = 'is-warn';
      textParts = [{ text: `Replaced by round ${status.latestRound}.` }];
      if (copyDrawerEl) copyDrawerEl.hidden = true;
    } else if (status.roundStatus === 'submitted') {
      if (status.notified) {
        const t = formatTime(status.submittedAt);
        barKind = 'is-ok';
        dotKind = 'is-ok';
        textParts = [
          { strong: true, text: t ? `Sent ${t}` : 'Sent' },
          { text: ' · Agent notified' },
        ];
      } else {
        barKind = 'is-warn';
        dotKind = 'is-warn';
        textParts = [{ text: 'Saved, but your agent was not notified. Say "done" in chat.' }];
      }
      if (copyDrawerEl) copyDrawerEl.hidden = true;
    } else if (status.submitting && showSubmittingBanner) {
      barKind = 'is-info';
      dotKind = '';
      textParts = [{ text: 'Sending to agent…' }];
    } else if (showCopiedNotice) {
      barKind = 'is-ok';
      dotKind = 'is-ok';
      textParts = [{ text: 'Answers copied. Paste into chat.' }];
    } else if (status.error) {
      const nativeAvailable = canSubmitViaNativeT3();
      barKind = 'is-err';
      dotKind = 'is-err';
      textParts = [{ text: status.error }];
      if (!status.online) {
        actions.push({ label: 'Retry', onClick: () => void probeAndHydrate() });
      }
      if (nativeAvailable) {
        actions.push({
          label: 'Send directly',
          primary: true,
          onClick: () => void submitFlow(),
        });
        actions.push({ label: 'Copy answers', onClick: btn => void doCopyAnswers(btn) });
      } else {
        actions.push({
          label: 'Copy answers',
          primary: true,
          onClick: btn => void doCopyAnswers(btn),
        });
      }
    } else if (status.forceSubmitPending) {
      barKind = 'is-warn';
      dotKind = 'is-warn';
      textParts = [{ text: 'Some required fields need attention.' }];
      actions.push({
        label: 'Send anyway',
        primary: true,
        onClick: () => void submitFlow(undefined, { force: true }),
      });
    } else if (status.conn === 'host-offline') {
      const nativeAvailable = canSubmitViaNativeT3();
      barKind = 'is-warn';
      dotKind = 'is-warn';
      if (nativeAvailable) {
        textParts = [{ text: 'Host machine is offline. Retry when awake, or send directly.' }];
        actions.push({ label: 'Retry', onClick: () => void probeAndHydrate() });
        actions.push({
          label: 'Send directly',
          primary: true,
          onClick: () => void submitFlow(),
        });
      } else {
        textParts = [{ text: 'Host machine is offline. Retry when awake, or copy answers.' }];
        actions.push({ label: 'Retry', onClick: () => void probeAndHydrate() });
        actions.push({
          label: 'Copy answers',
          primary: true,
          onClick: btn => void doCopyAnswers(btn),
        });
      }
    } else if (status.conn === 'wrong-machine') {
      const nativeAvailable = canSubmitViaNativeT3();
      barKind = 'is-warn';
      dotKind = 'is-warn';
      if (nativeAvailable) {
        textParts = [
          { text: 'This round belongs to another machine. Send directly or copy answers.' },
        ];
        actions.push({
          label: 'Send directly',
          primary: true,
          onClick: () => void submitFlow(),
        });
        actions.push({ label: 'Copy answers', onClick: btn => void doCopyAnswers(btn) });
      } else {
        textParts = [{ text: 'This round belongs to another machine. Copy answers into chat.' }];
        actions.push({
          label: 'Copy answers',
          primary: true,
          onClick: btn => void doCopyAnswers(btn),
        });
      }
    } else if (status.conn === 'never-connected') {
      const nativeAvailable = canSubmitViaNativeT3();
      barKind = 'is-warn';
      dotKind = 'is-warn';
      if (nativeAvailable) {
        textParts = [{ text: 'Remote server unavailable. Send directly to thread.' }];
        actions.push({ label: 'Retry', onClick: () => void probeAndHydrate() });
        actions.push({
          label: 'Send directly',
          primary: true,
          onClick: () => void submitFlow(),
        });
      } else {
        textParts = [{ text: "Can't reach your agent from this device. Retry, or copy answers." }];
        actions.push({ label: 'Retry', onClick: () => void probeAndHydrate() });
        actions.push({
          label: 'Copy answers',
          primary: true,
          onClick: btn => void doCopyAnswers(btn),
        });
      }
    } else if (status.conn === 'disconnected') {
      const nativeAvailable = canSubmitViaNativeT3();
      barKind = 'is-err';
      dotKind = 'is-err';
      if (nativeAvailable) {
        textParts = [{ text: 'Connection lost. Retry, or send directly to thread.' }];
        actions.push({ label: 'Retry', onClick: () => void probeAndHydrate() });
        actions.push({
          label: 'Send directly',
          primary: true,
          onClick: () => void submitFlow(),
        });
        actions.push({ label: 'Copy answers', onClick: btn => void doCopyAnswers(btn) });
      } else {
        textParts = [{ text: 'Connection lost. Retry when back, or copy answers.' }];
        actions.push({ label: 'Retry', onClick: () => void probeAndHydrate() });
        actions.push({
          label: 'Copy answers',
          primary: true,
          onClick: btn => void doCopyAnswers(btn),
        });
      }
    }

    if (textParts === null) {
      systemBarEl.hidden = true;
      lastSystemBarKey = '';
      return;
    }

    const nextKey = JSON.stringify({
      barKind,
      dotKind,
      textParts,
      actionLabels: actions.map(a => `${a.label}:${a.primary ? 1 : 0}`),
      submitting: status.submitting,
    });
    systemBarEl.hidden = false;
    if (nextKey === lastSystemBarKey) return;
    lastSystemBarKey = nextKey;

    systemBarEl.className = barKind ? `iui-system-bar ${barKind}` : 'iui-system-bar';
    systemMsgEl.textContent = '';
    const dot = el('span', dotKind ? `ui-dot ${dotKind}` : 'ui-dot');
    const textWrap = el('span', '');
    for (const part of textParts) {
      if (part.strong) {
        textWrap.appendChild(el('strong', '', part.text));
      } else {
        textWrap.appendChild(document.createTextNode(part.text));
      }
    }
    systemMsgEl.append(dot, textWrap);

    systemActionsEl.textContent = '';
    systemActionsEl.hidden = actions.length === 0;
    for (const act of actions) {
      const btn = el(
        'button',
        act.primary ? 'ui-btn ui-btn-primary ui-btn-sm' : 'ui-btn ui-btn-sm',
        act.label,
      );
      btn.type = 'button';
      btn.disabled = status.submitting;
      btn.addEventListener('click', () => act.onClick(btn));
      systemActionsEl.appendChild(btn);
    }
  }

  /* ---------- Validation & Submit ---------- */
  function validateAllFields({ paint = true } = {}) {
    const unanswered = [];
    const invalid = {};
    let firstBadEl = null;

    for (const [name, rec] of fields.entries()) {
      let errMsg = null;
      const val = rec.value;
      const empty = typeof rec.isEmpty === 'function' ? rec.isEmpty() : isEmptyValue(val);
      if (rec.required && empty) {
        unanswered.push(name);
        errMsg = 'Required';
      } else if (typeof rec.validate === 'function') {
        try {
          errMsg = rec.validate(val) || null;
        } catch (err) {
          errMsg = err?.message || 'Invalid value';
        }
        if (errMsg) invalid[name] = errMsg;
      }

      if (paint) {
        if (rec.shellEl) rec.shellEl.classList.toggle('is-invalid', Boolean(errMsg));
        if (rec.errorEl) {
          rec.errorEl.textContent = errMsg || '';
          rec.errorEl.hidden = !errMsg;
        }
      }
      if (errMsg && !firstBadEl) {
        firstBadEl = rec.shellEl || rec.el;
      }
    }

    return { unanswered, invalid, firstBadEl };
  }

  function clearFieldError(rec) {
    if (rec.shellEl) rec.shellEl.classList.remove('is-invalid');
    if (rec.errorEl) {
      rec.errorEl.textContent = '';
      rec.errorEl.hidden = true;
    }
  }

  function buildCopyText() {
    const snap = buildAnswersSnapshot();
    const { unanswered, invalid } = validateAllFields({ paint: false });
    const tracker = { stripped: false };
    const cleanAnswers = stripImagesForCopy(snap.answers, tracker);
    for (const rec of fields.values()) {
      if (typeof rec.hasBinaryData === 'function' && rec.hasBinaryData()) {
        tracker.stripped = true;
      }
    }
    const payload = {
      v: 1,
      session: cfg.session,
      round: cfg.round,
      answers: cleanAnswers,
      notes: snap.notes,
      message: snap.message,
      untouched: snap.untouched,
      unanswered,
      invalid,
    };
    const header = tracker.stripped
      ? `Paste into chat (canvas drawings/images aren't included in copied text; pin notes are kept):\n`
      : '';
    return {
      text: `${header}\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``,
      hadImages: tracker.stripped,
    };
  }

  function beginSubmittingUi() {
    status.submitting = true;
    status.error = '';
    showSubmittingBanner = false;
    if (slowSubmitTimer) clearTimeout(slowSubmitTimer);
    slowSubmitTimer = setTimeout(() => {
      slowSubmitTimer = null;
      if (status.submitting) {
        showSubmittingBanner = true;
        emitStatus();
      }
    }, 300);
    emitStatus();
  }

  function endSubmittingUi() {
    if (slowSubmitTimer) {
      clearTimeout(slowSubmitTimer);
      slowSubmitTimer = null;
    }
    showSubmittingBanner = false;
    status.submitting = false;
  }

  function applyAnswerValue(rawName, value, opts = {}) {
    if (!rawName) return;
    const key = String(rawName).trim();
    if (!key) return;
    const shouldTouch =
      opts.touch !== undefined ? Boolean(opts.touch) : !isSilentPhase && hasUserInteraction;

    if (fields.has(key)) {
      const rec = fields.get(key);
      rec.value = value;
      if (shouldTouch) {
        rec.touched = true;
        dirtyFields.add(key);
      }
      clearFieldError(rec);
      if (typeof rec.restore === 'function') {
        const prevSilent = isSilentPhase;
        isSilentPhase = true;
        try {
          rec.restore(value, {
            fromDraft: false,
            fromPrevRound: false,
            notes: collectFieldNotes(key),
          });
        } finally {
          isSilentPhase = prevSilent;
        }
      }
    } else {
      if (value === undefined) {
        delete adHocValues[key];
      } else {
        adHocValues[key] = value;
      }
      if (shouldTouch) {
        adHocTouched.add(key);
        dirtyAdHoc.add(key);
      }
    }
    if (!isSilentPhase) {
      emitChange(key);
      if (!opts.skipDraft && shouldTouch) scheduleDraft();
    }
  }

  async function performDaemonSubmit(unanswered, invalid) {
    const url = transportUrl(roundPath('submit'));
    if (!url) {
      markConnectionLost();
      return { ok: false, reason: 'offline' };
    }

    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }

    beginSubmittingUi();

    const snap = buildAnswersSnapshot();
    const rawAnswers = { ...snap.answers };
    try {
      for (const [name, rec] of fields.entries()) {
        if (typeof rec.serializeForSubmit === 'function') {
          const exported = await rec.serializeForSubmit();
          if (exported !== undefined) rawAnswers[name] = exported;
        }
      }
    } catch (err) {
      endSubmittingUi();
      status.error = `Could not prepare submission: ${err?.message || 'export failed'}`;
      emitStatus();
      return { ok: false, reason: 'error', error: status.error };
    }

    const wireAnswers = await serializeForWire(rawAnswers);
    const body = {
      v: 1,
      token: cfg.token,
      session: cfg.session,
      round: cfg.round,
      answers: wireAnswers,
      notes: snap.notes,
      message: snap.message,
      untouched: snap.untouched,
      unanswered,
      invalid,
      internal: Object.keys(internalState).length > 0 ? internalState : undefined,
    };

    const serializedBody = JSON.stringify(body);

    const postSubmitOnce = async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60000);
      try {
        return await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: serializedBody,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    };

    const reconcileAfterUncertainSubmit = async fallbackMark => {
      const reconnected = await probeAndHydrate();
      if (isLocked()) {
        return {
          ok: status.roundStatus === 'submitted',
          transport: status.transportKind || undefined,
          reason: status.roundStatus === 'submitted' ? undefined : 'locked',
        };
      }
      if (reconnected) {
        status.error = 'Submit did not complete. Please try again.';
        emitStatus();
        return { ok: false, reason: 'error', error: status.error };
      }
      fallbackMark();
      return { ok: false, reason: status.conn === 'host-offline' ? 'host-offline' : 'offline' };
    };

    let res;
    try {
      res = await postSubmitOnce();
    } catch {
      endSubmittingUi();
      return reconcileAfterUncertainSubmit(() => markConnectionLost());
    }

    if (res.status === 503) {
      const d = await res.json().catch(() => ({}));
      if (d.retryable === true) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        try {
          res = await postSubmitOnce();
        } catch {
          endSubmittingUi();
          return reconcileAfterUncertainSubmit(() => markConnectionLost());
        }
      } else {
        endSubmittingUi();
        return reconcileAfterUncertainSubmit(() => {
          if (d.offline) {
            markHostOffline();
          } else {
            markConnectionLost();
          }
        });
      }
    }

    if (res.status === 503 || res.status === 504) {
      const d = await res.json().catch(() => ({}));
      endSubmittingUi();
      return reconcileAfterUncertainSubmit(() => {
        if (d.offline) {
          markHostOffline();
        } else {
          markConnectionLost();
        }
      });
    }

    if (res.status === 409) {
      const d = await res.json().catch(() => ({}));
      endSubmittingUi();
      const refreshed = await probeAndHydrate();
      if (!refreshed) {
        status.roundStatus = d.status === 'superseded' ? 'superseded' : 'submitted';
        status.latestRound = d.latestRound || status.latestRound;
        applyLockState();
        emitStatus();
      }
      return {
        ok: status.roundStatus === 'submitted',
        reason: status.roundStatus === 'submitted' ? undefined : 'superseded',
      };
    }

    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      endSubmittingUi();
      status.error = d.error || `Submit failed (HTTP ${res.status})`;
      emitStatus();
      return { ok: false, reason: 'error', error: status.error };
    }

    const data = await res.json().catch(() => ({}));
    if (data.alreadySubmitted === true) {
      endSubmittingUi();
      const refreshed = await probeAndHydrate();
      if (!refreshed) {
        status.roundStatus = 'submitted';
        // biome-ignore lint/plugin/no-date: fallback ISO timestamp inside browser-only iframe script
        status.submittedAt = data.submittedAt || new Date().toISOString();
        status.notified = Boolean(data.notified);
        status.draftState = '';
        status.error = '';
        status.forceSubmitPending = false;
        applyLockState();
        emitStatus();
      }
      return { ok: true, transport: status.transportKind || 'local', alreadySubmitted: true };
    }

    status.roundStatus = 'submitted';
    // biome-ignore lint/plugin/no-date: fallback ISO timestamp inside browser-only iframe script
    status.submittedAt = data.submittedAt || new Date().toISOString();
    status.notified = Boolean(data.notified);
    status.draftState = '';
    status.error = '';
    status.forceSubmitPending = false;
    endSubmittingUi();
    ackedLocalSeq = localSeq;
    applyLockState();
    emitStatus();
    return { ok: true, transport: status.transportKind || 'local' };
  }

  async function performNativeT3Submit(unanswered, invalid) {
    const snap = buildAnswersSnapshot();
    const payload = {
      v: 1,
      session: cfg.session,
      round: cfg.round,
      answers: stripBinariesForDraft(snap.answers),
      notes: snap.notes,
      message: snap.message,
      untouched: snap.untouched,
      unanswered,
      invalid,
    };
    beginSubmittingUi();
    try {
      const summary = cfg.title ? `Submitted: ${cfg.title}` : `Submitted round ${cfg.round}`;
      await window.t3.submit(payload, { label: summary.slice(0, 240) });
      status.roundStatus = 'submitted';
      // biome-ignore lint/plugin/no-date: browser-only ISO timestamp inside inlined iframe script
      status.submittedAt = new Date().toISOString();
      status.notified = true;
      status.transportKind = 'native';
      status.draftState = '';
      status.forceSubmitPending = false;
      endSubmittingUi();
      applyLockState();
      emitStatus();
      return { ok: true, transport: 'native' };
    } catch (err) {
      endSubmittingUi();
      status.error = err?.message || 'Could not submit natively; use Copy answers instead.';
      emitStatus();
      return { ok: false, reason: 'error', error: status.error };
    }
  }

  async function submitFlow(extraAnswers, opts = {}) {
    if (isLocked()) return { ok: false, reason: 'locked' };
    if (status.submitting) return { ok: false, reason: 'submitting' };
    if (!hasUserInteraction) {
      reportDevError('IUI.submit() must be called from a user interaction (click, tap, or key).');
      return { ok: false, reason: 'no-user-activation' };
    }

    let mergedExtras = false;
    if (extraAnswers && typeof extraAnswers === 'object' && !Array.isArray(extraAnswers)) {
      for (const [k, v] of Object.entries(extraAnswers)) {
        applyAnswerValue(k, v, { touch: true, skipDraft: true });
        mergedExtras = true;
      }
    }
    if (opts && opts.notes && typeof opts.notes === 'object' && !Array.isArray(opts.notes)) {
      for (const [k, v] of Object.entries(opts.notes)) {
        const str = String(v ?? '');
        dirtyNotes.add(k);
        if (str.trim() === '') {
          delete notes[k];
        } else {
          notes[k] = str;
        }
        mergedExtras = true;
      }
    }
    if (opts && typeof opts.message === 'string') {
      dirtyMessage = true;
      message = opts.message;
      mergedExtras = true;
    }
    if (mergedExtras) {
      localSeq += 1;
      status.forceSubmitPending = false;
      status.error = '';
    }

    if (status.conn === 'connecting' || inFlightProbe) {
      await probeAndHydrate();
      if (isLocked()) return { ok: false, reason: 'locked' };
      if (status.submitting) return { ok: false, reason: 'submitting' };
    }

    const { unanswered, invalid, firstBadEl } = validateAllFields();
    const hasProblems = unanswered.length > 0 || Object.keys(invalid).length > 0;
    const allowForce = opts?.force === true;

    if (hasProblems && !allowForce) {
      status.forceSubmitPending = true;
      emitStatus();
      if (firstBadEl && typeof firstBadEl.scrollIntoView === 'function') {
        firstBadEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return { ok: false, reason: 'validation', unanswered, invalid };
    }

    if (status.conn === 'connected') {
      return performDaemonSubmit(unanswered, invalid);
    }
    if (canSubmitViaNativeT3()) {
      return performNativeT3Submit(unanswered, invalid);
    }
    const copied = await doCopyAnswers();
    return { ok: false, reason: copied ? 'copied' : 'copy-drawer' };
  }

  /* ---------- Field Shell & Registration ---------- */
  function createFieldShell(hostEl, { name, label, hint, required, hasNote }) {
    const shell = el('div', 'ui-field');
    if (label || hint || required) {
      const head = el('div', 'ui-field-head');
      if (label || required) {
        const lbl = el('div', 'ui-field-label');
        lbl.appendChild(document.createTextNode(label || name || ''));
        if (required) lbl.appendChild(el('span', 'ui-req', '*'));
        head.appendChild(lbl);
      }
      if (hint) head.appendChild(el('span', 'ui-field-hint', hint));
      shell.appendChild(head);
    }

    const body = el('div', 'ui-field-body');
    shell.appendChild(body);

    let noteInput = null;
    if (hasNote && name) {
      const noteWrap = el('div', 'ui-note-wrap');
      noteInput = el('input', 'ui-input ui-note-input');
      noteInput.type = 'text';
      noteInput.placeholder = 'Optional note…';
      if (notes[name]) noteInput.value = notes[name];
      noteInput.addEventListener('input', () => {
        dirtyNotes.add(name);
        if (noteInput.value.trim() === '') {
          delete notes[name];
        } else {
          notes[name] = noteInput.value;
        }
        emitChange(name);
        scheduleDraft();
      });
      noteWrap.appendChild(noteInput);
      shell.appendChild(noteWrap);
    }

    const errorEl = el('div', 'ui-field-error');
    errorEl.hidden = true;
    shell.appendChild(errorEl);

    return { shell, body, noteInput, errorEl };
  }

  function makeFieldHandle(rec) {
    return {
      get name() {
        return rec.name;
      },
      get el() {
        return rec.el;
      },
      get content() {
        return rec.bodyEl;
      },
      get locked() {
        return isLocked();
      },
      attr(k) {
        return rec.el.getAttribute(k);
      },
      get() {
        return rec.value;
      },
      set(val, opts = {}) {
        if (!rec.name) return;
        rec.value = val;
        const shouldTouch = opts.touch !== undefined ? Boolean(opts.touch) : !isSilentPhase;
        if (shouldTouch) rec.touched = true;
        if (!isSilentPhase) dirtyFields.add(rec.name);
        clearFieldError(rec);
        if (!isSilentPhase) {
          emitChange(rec.name);
          scheduleDraft();
        }
      },
      note(key, text) {
        if (!rec.name) return '';
        const targetKey = key ? `${rec.name}.${key}` : rec.name;
        if (arguments.length < 2 || text === undefined) {
          return notes[targetKey] || '';
        }
        const str = String(text ?? '');
        if (!isSilentPhase) dirtyNotes.add(targetKey);
        if (str.trim() === '') {
          delete notes[targetKey];
        } else {
          notes[targetKey] = str;
        }
        if (!key && rec.noteInput && rec.noteInput.value !== str) rec.noteInput.value = str;
        if (!isSilentPhase) {
          emitChange(rec.name);
          scheduleDraft();
        }
        return str;
      },
      setInternal(data) {
        if (!rec.name) return;
        if (data === undefined || data === null) {
          delete internalState[rec.name];
        } else {
          internalState[rec.name] = data;
        }
      },
      getInternal() {
        return rec.name ? internalState[rec.name] : undefined;
      },
      isTouched() {
        return Boolean(rec.touched);
      },
      markTouched() {
        rec.touched = true;
      },
      get restore() {
        return rec.restore;
      },
      set restore(fn) {
        rec.restore = fn;
      },
      get validate() {
        return rec.validate;
      },
      set validate(fn) {
        rec.validate = fn;
      },
      get onLock() {
        return rec.onLock;
      },
      set onLock(fn) {
        rec.onLock = fn;
      },
      get serializeForSubmit() {
        return rec.serializeForSubmit;
      },
      set serializeForSubmit(fn) {
        rec.serializeForSubmit = fn;
      },
      get isEmpty() {
        return rec.isEmpty;
      },
      set isEmpty(fn) {
        rec.isEmpty = fn;
      },
      get hasBinaryData() {
        return rec.hasBinaryData;
      },
      set hasBinaryData(fn) {
        rec.hasBinaryData = fn;
      },
    };
  }

  function registerComponent(tag, def, isInternal) {
    const cleanTag = String(tag || '')
      .toLowerCase()
      .trim();
    if (!cleanTag || !cleanTag.includes('-')) {
      throw new Error(`Invalid custom element tag: "${tag}"`);
    }
    if (!isInternal && cleanTag.startsWith('ui-')) {
      const msg = `Cannot define reserved tag <${cleanTag}>; ui-* namespace belongs to core.`;
      reportDevError(msg);
      throw new Error(msg);
    }
    if (definedTags.has(cleanTag) || customElements.get(cleanTag)) {
      const msg = `Tag <${cleanTag}> is already defined.`;
      reportDevError(msg);
      throw new Error(msg);
    }
    definedTags.add(cleanTag);

    const allowedAttrs = Array.isArray(def.attrs)
      ? new Set([
          'name',
          'label',
          'hint',
          'value',
          'required',
          'note',
          'id',
          'class',
          'style',
          'hidden',
          'title',
          'slot',
          'tabindex',
          'role',
          ...def.attrs.map(a => a.toLowerCase()),
        ])
      : null;

    class DefinedComponent extends HTMLElement {
      connectedCallback() {
        if (this._iuiMounted) return;
        onReady(() => {
          if (this._iuiMounted) return;
          this._iuiMounted = true;

          if (allowedAttrs) {
            for (const attr of Array.from(this.attributes)) {
              const an = attr.name.toLowerCase();
              if (an.startsWith('data-') || an.startsWith('aria-') || allowedAttrs.has(an)) {
                continue;
              }
              reportDevError(`Unknown attribute "${an}" on <${cleanTag}>.`);
            }
          }

          const rawName = (this.getAttribute('name') || '').trim();
          const needsName = Boolean(def.needsName);
          if (needsName && !rawName) {
            reportDevError(`<${cleanTag}> is missing required "name" attribute.`);
          }
          if (rawName && fields.has(rawName)) {
            reportDevError(`Duplicate field name "${rawName}" on <${cleanTag}>.`);
          }

          const name = rawName && !fields.has(rawName) ? rawName : null;
          const label = this.getAttribute('label') || '';
          const hint = this.getAttribute('hint') || '';
          const required = this.hasAttribute('required');
          const hasNote = this.hasAttribute('note') && !def.handlesOwnNote;
          const hasExplicitValue = this.hasAttribute('value') && this.getAttribute('value') !== '';

          const origChildren = Array.from(this.childNodes);

          let shell = null;
          let body = this;
          let noteInput = null;
          let errorEl = null;

          if (!def.noShell) {
            const built = createFieldShell(this, { name, label, hint, required, hasNote });
            shell = built.shell;
            body = built.body;
            noteInput = built.noteInput;
            errorEl = built.errorEl;
          }

          const rec = {
            name,
            el: this,
            shellEl: shell,
            bodyEl: body,
            noteInput,
            errorEl,
            required,
            hasExplicitValue,
            value: undefined,
            touched: false,
            restore: null,
            validate: null,
            onLock: null,
            serializeForSubmit: null,
            isEmpty: null,
            hasBinaryData: null,
          };

          if (name) {
            fields.set(name, rec);
          } else {
            displayComponents.push(rec);
          }

          const fieldHandle = makeFieldHandle(rec);
          fieldHandle.origChildren = origChildren;

          const prevSilent = isSilentPhase;
          isSilentPhase = true;
          try {
            if (shell) {
              this.textContent = '';
              this.appendChild(shell);
            }
            def.mount(this, fieldHandle, origChildren);
          } catch (err) {
            reportDevError(`Failed to mount <${cleanTag}>: ${err.message}`);
          } finally {
            isSilentPhase = prevSilent;
          }
        });
      }
    }

    customElements.define(cleanTag, DefinedComponent);
  }

  /* ---------- Public window.IUI ---------- */
  const IUI = {
    define(tag, def) {
      if (!def || typeof def.mount !== 'function') {
        throw new Error(`IUI.define("${tag}", { mount }) requires a mount function.`);
      }
      registerComponent(tag, def, false);
    },

    field(opts) {
      if (!opts || !opts.name) throw new Error('IUI.field({ name }) requires a name.');
      const name = String(opts.name).trim();
      if (fields.has(name)) {
        reportDevError(`Duplicate field name "${name}" in IUI.field().`);
        return makeFieldHandle(fields.get(name));
      }
      const rec = {
        name,
        el: opts.el || null,
        shellEl: opts.el || null,
        bodyEl: opts.el || null,
        noteInput: null,
        errorEl: null,
        required: Boolean(opts.required),
        hasExplicitValue: opts.value !== undefined,
        value: opts.value,
        touched: false,
        restore: opts.restore || null,
        validate: opts.validate || null,
        onLock: opts.onLock || null,
        serializeForSubmit: opts.serializeForSubmit || null,
        isEmpty: opts.isEmpty || null,
        hasBinaryData: opts.hasBinaryData || null,
      };
      fields.set(name, rec);
      return makeFieldHandle(rec);
    },

    set(name, value, opts = {}) {
      if (isLocked() && !isSilentPhase) return;
      applyAnswerValue(name, value, opts);
    },

    get(name) {
      if (!name) return undefined;
      const key = String(name).trim();
      if (fields.has(key)) return fields.get(key).value;
      return adHocValues[key];
    },

    note(name, text) {
      if (!name) return '';
      const key = String(name).trim();
      if (arguments.length < 2 || text === undefined) {
        return notes[key] || '';
      }
      if (isLocked() && !isSilentPhase) return notes[key] || '';
      const str = String(text ?? '');
      if (!isSilentPhase) dirtyNotes.add(key);
      if (str.trim() === '') {
        delete notes[key];
      } else {
        notes[key] = str;
      }
      const rec = fields.get(key);
      if (rec && rec.noteInput && rec.noteInput.value !== str) rec.noteInput.value = str;
      if (!isSilentPhase) {
        emitChange(key);
        scheduleDraft();
      }
      return str;
    },

    message(text) {
      if (arguments.length < 1 || text === undefined) return message;
      if (isLocked() && !isSilentPhase) return message;
      dirtyMessage = true;
      message = String(text ?? '');
      if (!isSilentPhase) {
        emitChange(null);
        scheduleDraft();
      }
      return message;
    },

    draft() {
      const snap = buildAnswersSnapshot();
      return {
        answers: deepClone(snap.answers),
        notes: { ...snap.notes },
        message: snap.message,
        touched: [...snap.touched],
        untouched: [...snap.untouched],
      };
    },

    submit(answers, opts) {
      return submitFlow(answers, opts);
    },

    status() {
      return getStatusSnapshot();
    },

    copy() {
      return doCopyAnswers();
    },

    on(event, fn) {
      if (typeof fn !== 'function') return () => {};
      if (event === 'change') {
        changeListeners.add(fn);
        return () => changeListeners.delete(fn);
      }
      if (event === 'status') {
        statusListeners.add(fn);
        return () => statusListeners.delete(fn);
      }
      if (event === 'hydrate') {
        hydrateListeners.add(fn);
        if (lastHydratePayload !== null) {
          const prevSilent = isSilentPhase;
          isSilentPhase = true;
          try {
            fn(deepClone(lastHydratePayload));
          } catch (err) {
            // biome-ignore lint/suspicious/noConsole: surfaces extension listener failures during preview
            console.error('[iui] hydrate listener error:', err);
          } finally {
            isSilentPhase = prevSilent;
          }
        }
        return () => hydrateListeners.delete(fn);
      }
      return () => {};
    },

    submitLabel(strOrFn) {
      customSubmitLabel = strOrFn;
      emitStatus();
    },
  };

  window.IUI = Object.freeze(IUI);

  /* ================================================================
   * CORE COMPONENT 1: <ui-choice>
   * ================================================================ */
  registerComponent(
    'ui-choice',
    {
      needsName: true,
      attrs: ['options', 'multi', 'other'],
      mount(host, field, origChildren) {
        const multi = host.hasAttribute('multi');
        const allowOther = host.hasAttribute('other');

        const optionEls = origChildren.filter(
          n => n.nodeType === 1 && n.tagName.toLowerCase() === 'ui-option',
        );

        let options = [];
        if (optionEls.length > 0) {
          options = optionEls.map((optEl, idx) => {
            const value = (optEl.getAttribute('value') || '').trim() || `opt-${idx + 1}`;
            const recommended = optEl.hasAttribute('recommended');
            const nodes = Array.from(optEl.childNodes);
            const hasMediaOrBlock =
              optEl.querySelector('img, svg, pre, table, video, canvas, div, ul, ol') !== null;
            const rawText = (optEl.textContent || '').trim();
            const hasMultiLineOrMarkup =
              optEl.querySelector('p, br, small, strong, code, span') !== null ||
              rawText.length > 36;
            return {
              value,
              recommended,
              nodes,
              text: rawText || value,
              hasMediaOrBlock,
              hasMultiLineOrMarkup,
            };
          });
        } else {
          options = parseShortOptions(host.getAttribute('options')).map(o => ({
            value: o.value,
            recommended: false,
            nodes: [document.createTextNode(o.label)],
            text: o.label,
            hasMediaOrBlock: false,
            hasMultiLineOrMarkup: o.label.length > 36,
          }));
        }

        if (allowOther) {
          options.push({
            value: 'other',
            recommended: false,
            nodes: [document.createTextNode('Other')],
            text: 'Other',
            hasMediaOrBlock: false,
            hasMultiLineOrMarkup: false,
            isOther: true,
          });
        }

        const validIds = new Set(options.map(o => o.value));

        const layout = (() => {
          if (options.some(o => o.hasMediaOrBlock)) return 'grid';
          if (options.some(o => o.hasMultiLineOrMarkup)) return 'rows';
          return 'pills';
        })();

        const containerClass = {
          grid: 'ui-grid',
          rows: 'ui-choice-rows',
          pills: 'ui-choice-pills',
        }[layout];
        const container = el('div', containerClass);

        let selected = [];
        const controls = new Map();

        const initialAttr = host.getAttribute('value');
        if (initialAttr) {
          if (multi) {
            selected = initialAttr
              .split(',')
              .map(s => s.trim())
              .filter(id => validIds.has(id));
          } else {
            selected = validIds.has(initialAttr.trim()) ? [initialAttr.trim()] : [];
          }
        }

        let otherInput = null;

        const paint = () => {
          for (const [id, ctrl] of controls.entries()) {
            const active = selected.includes(id);
            ctrl.wrapEl.classList.toggle('is-active', active);
            ctrl.clickEl.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
          if (otherInput) {
            otherInput.hidden = !selected.includes('other') && otherInput.value.trim() === '';
          }
        };

        const commit = () => {
          paint();
          if (multi) {
            field.set(selected.length > 0 ? [...selected] : null);
          } else {
            field.set(selected[0] ?? null);
          }
        };

        const toggle = id => {
          if (field.locked) return;
          if (multi) {
            selected = selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id];
          } else {
            selected = selected[0] === id ? [] : [id];
          }
          commit();
          if (id === 'other' && selected.includes('other') && otherInput) {
            otherInput.hidden = false;
            otherInput.focus();
          }
        };

        for (const opt of options) {
          if (layout === 'pills') {
            const btn = el('button', 'ui-pill');
            btn.type = 'button';
            btn.append(...opt.nodes);
            if (opt.recommended) btn.appendChild(el('span', 'ui-badge', 'Recommended'));
            btn.addEventListener('click', () => toggle(opt.value));
            controls.set(opt.value, { wrapEl: btn, clickEl: btn });
            container.appendChild(btn);
          } else if (layout === 'rows') {
            const btn = el('button', 'ui-choice-row');
            btn.type = 'button';
            const ind = el('span', multi ? 'ui-choice-indicator is-multi' : 'ui-choice-indicator');
            const bodyWrap = el('span', 'ui-choice-row-content');
            const contentLine = el('span', '');
            contentLine.append(...opt.nodes);
            bodyWrap.appendChild(contentLine);
            if (opt.recommended) {
              const badgeRow = el('span', '');
              badgeRow.appendChild(el('span', 'ui-badge', 'Recommended'));
              bodyWrap.appendChild(badgeRow);
            }
            btn.append(ind, bodyWrap);
            btn.addEventListener('click', () => toggle(opt.value));
            controls.set(opt.value, { wrapEl: btn, clickEl: btn });
            container.appendChild(btn);
          } else {
            const card = el('div', 'ui-choice-card');
            const headBtn = el('button', 'ui-choice-card-head');
            headBtn.type = 'button';
            const ind = el('span', multi ? 'ui-choice-indicator is-multi' : 'ui-choice-indicator');
            const titleText = opt.isOther ? 'Other' : opt.value;
            const titleNode = el('span', '', titleText);
            headBtn.append(ind, titleNode);
            if (opt.recommended) headBtn.appendChild(el('span', 'ui-badge', 'Recommended'));
            headBtn.addEventListener('click', () => toggle(opt.value));

            const body = el('div', 'ui-choice-card-body');
            if (!opt.isOther) {
              body.append(...opt.nodes);
              const firstEl = body.firstElementChild;
              if (firstEl && /^H[1-6]$/.test(firstEl.tagName)) {
                titleNode.textContent = firstEl.textContent.trim() || titleText;
                firstEl.remove();
              } else if (firstEl && firstEl.tagName === 'STRONG') {
                titleNode.textContent = firstEl.textContent.trim() || titleText;
              }
            } else {
              body.appendChild(el('span', 'ui-muted', 'Write your own option below.'));
            }
            card.append(headBtn, body);
            controls.set(opt.value, { wrapEl: card, clickEl: headBtn });
            container.appendChild(card);
          }
        }

        field.content.appendChild(container);

        if (allowOther) {
          otherInput = el('input', 'ui-input ui-other-input');
          otherInput.type = 'text';
          otherInput.placeholder = 'Specify other…';
          otherInput.hidden = true;
          otherInput.addEventListener('input', () => {
            if (field.locked) return;
            const txt = otherInput.value;
            field.note('other', txt);
            if (txt.trim() && !selected.includes('other')) {
              selected = multi ? [...selected, 'other'] : ['other'];
              commit();
            }
          });
          field.content.appendChild(otherInput);
        }

        field.restore = (val, meta) => {
          if (val === null || val === undefined) {
            selected = [];
          } else if (multi) {
            const arr = Array.isArray(val) ? val : [val];
            selected = arr.filter(id => validIds.has(id));
          } else {
            selected = typeof val === 'string' && validIds.has(val) ? [val] : [];
          }
          if (multi) {
            field.set(selected.length > 0 ? [...selected] : null, { touch: field.isTouched() });
          } else {
            field.set(selected[0] ?? null, { touch: field.isTouched() });
          }
          if (otherInput && meta?.notes?.other !== undefined) {
            otherInput.value = meta.notes.other;
          }
          paint();
        };

        field.onLock = locked => {
          for (const ctrl of controls.values()) ctrl.clickEl.disabled = locked;
          if (otherInput) otherInput.disabled = locked;
        };

        if (selected.length > 0) {
          commit();
        } else {
          paint();
        }
      },
    },
    true,
  );

  /* ================================================================
   * CORE COMPONENT 2: <ui-triage>
   * ================================================================ */
  registerComponent(
    'ui-triage',
    {
      needsName: true,
      handlesOwnNote: true,
      attrs: ['options'],
      mount(host, field, origChildren) {
        const allowNotes = host.hasAttribute('note');
        const options = parseShortOptions(host.getAttribute('options'));
        if (options.length === 0) {
          options.push({ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' });
        }
        const validVerdicts = new Set(options.map(o => o.value));

        const itemEls = origChildren.filter(
          n => n.nodeType === 1 && n.tagName.toLowerCase() === 'ui-item',
        );

        const items = itemEls.map((itemEl, idx) => ({
          id: (itemEl.getAttribute('value') || '').trim() || `item-${idx + 1}`,
          initialVerdict: (itemEl.getAttribute('verdict') || '').trim(),
          nodes: Array.from(itemEl.childNodes),
        }));
        const validItemIds = new Set(items.map(it => it.id));

        const itemInitialVerdicts = {};
        for (const it of items) {
          if (it.initialVerdict && validVerdicts.has(it.initialVerdict)) {
            itemInitialVerdicts[it.id] = it.initialVerdict;
          }
        }

        let verdicts = { ...itemInitialVerdicts };

        const rawVal = host.getAttribute('value');
        if (rawVal) {
          try {
            const parsed = JSON.parse(rawVal);
            if (parsed && typeof parsed === 'object') {
              for (const [k, v] of Object.entries(parsed)) {
                if (validItemIds.has(k) && validVerdicts.has(v)) verdicts[k] = v;
              }
            }
          } catch {
            reportDevError(`<ui-triage name="${field.name}"> has invalid JSON in value attribute.`);
          }
        }

        let bulkSelect = null;
        let bulkCounter = null;
        if (items.length >= 3) {
          const bar = el('div', 'ui-triage-bar');
          bulkCounter = el('span', 'ui-muted', `0 / ${items.length} triaged`);
          const bulkWrap = el('div', 'ui-row');
          bulkSelect = el('select', 'ui-select');
          const placeholderOpt = el('option', '', 'Set remaining to…');
          placeholderOpt.value = '';
          bulkSelect.appendChild(placeholderOpt);
          for (const opt of options) {
            const o = el('option', '', opt.label);
            o.value = opt.value;
            bulkSelect.appendChild(o);
          }
          bulkSelect.addEventListener('change', () => {
            const pick = bulkSelect.value;
            bulkSelect.value = '';
            if (!pick || field.locked) return;
            let changed = false;
            for (const it of items) {
              if (!verdicts[it.id]) {
                verdicts[it.id] = pick;
                changed = true;
              }
            }
            if (changed) commit();
          });
          bulkWrap.appendChild(bulkSelect);
          bar.append(bulkCounter, bulkWrap);
          field.content.appendChild(bar);
        }

        const list = el('div', 'ui-triage-list');
        const rowControls = new Map();

        const paint = () => {
          let count = 0;
          for (const it of items) {
            const cur = verdicts[it.id] || null;
            if (cur) count++;
            const ctrl = rowControls.get(it.id);
            if (!ctrl) continue;
            for (const [v, btn] of ctrl.btns.entries()) {
              const active = cur === v;
              btn.classList.toggle('is-active', active);
              btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            }
          }
          if (bulkCounter) bulkCounter.textContent = `${count} / ${items.length} triaged`;
        };

        const commit = () => {
          paint();
          const out = {};
          for (const it of items) {
            if (verdicts[it.id]) out[it.id] = verdicts[it.id];
          }
          field.set(Object.keys(out).length > 0 ? out : null);
        };

        for (const it of items) {
          const row = el('div', 'ui-triage-item');
          const main = el('div', 'ui-triage-main');
          const content = el('div', 'ui-triage-content');
          content.append(...it.nodes);

          const actions = el('div', 'ui-triage-actions');
          const btnMap = new Map();
          for (const opt of options) {
            const btn = el('button', 'ui-btn ui-btn-sm', opt.label);
            btn.type = 'button';
            btn.addEventListener('click', () => {
              if (field.locked) return;
              if (verdicts[it.id] === opt.value) {
                delete verdicts[it.id];
              } else {
                verdicts[it.id] = opt.value;
              }
              commit();
            });
            btnMap.set(opt.value, btn);
            actions.appendChild(btn);
          }

          let noteBtn = null;
          let noteInput = null;
          if (allowNotes) {
            noteBtn = el('button', 'ui-btn ui-btn-sm ui-btn-ghost', 'Note');
            noteBtn.type = 'button';
            noteInput = el('input', 'ui-input ui-note-input');
            noteInput.type = 'text';
            noteInput.placeholder = 'Optional note…';
            noteInput.hidden = true;
            noteBtn.addEventListener('click', () => {
              noteInput.hidden = !noteInput.hidden;
              if (!noteInput.hidden) noteInput.focus();
            });
            noteInput.addEventListener('input', () => {
              field.note(it.id, noteInput.value);
              noteBtn.classList.toggle('is-active', noteInput.value.trim() !== '');
            });
            actions.appendChild(noteBtn);
          }

          main.append(content, actions);
          row.appendChild(main);
          if (noteInput) row.appendChild(noteInput);

          rowControls.set(it.id, { btns: btnMap, noteBtn, noteInput });
          list.appendChild(row);
        }

        field.content.appendChild(list);

        field.restore = (val, meta) => {
          // When carrying forward from a previous round, preserve <ui-item verdict="..."> for new items
          verdicts = meta?.fromPrevRound ? { ...itemInitialVerdicts } : {};
          if (val && typeof val === 'object') {
            for (const [k, v] of Object.entries(val)) {
              if (validItemIds.has(k) && validVerdicts.has(v)) verdicts[k] = v;
            }
          }
          if (meta?.notes) {
            for (const it of items) {
              const ctrl = rowControls.get(it.id);
              const txt = meta.notes[it.id];
              if (ctrl?.noteInput && txt !== undefined) {
                ctrl.noteInput.value = txt;
                ctrl.noteInput.hidden = txt.trim() === '';
                if (ctrl.noteBtn) ctrl.noteBtn.classList.toggle('is-active', txt.trim() !== '');
              }
            }
          }
          field.set(Object.keys(verdicts).length > 0 ? { ...verdicts } : null, {
            touch: field.isTouched(),
          });
          paint();
        };

        field.onLock = locked => {
          if (bulkSelect) bulkSelect.disabled = locked;
          for (const ctrl of rowControls.values()) {
            for (const btn of ctrl.btns.values()) btn.disabled = locked;
            if (ctrl.noteBtn) ctrl.noteBtn.disabled = locked;
            if (ctrl.noteInput) ctrl.noteInput.disabled = locked;
          }
        };

        if (Object.keys(verdicts).length > 0) {
          commit();
        } else {
          paint();
        }
      },
    },
    true,
  );

  /* ================================================================
   * CORE COMPONENT 3: <ui-range>
   * ================================================================ */
  registerComponent(
    'ui-range',
    {
      needsName: true,
      attrs: ['min', 'max', 'step', 'unit', 'left', 'right'],
      mount(host, field) {
        const min = Number(host.getAttribute('min') ?? 1);
        const max = Number(host.getAttribute('max') ?? 5);
        const rawStep = Number(host.getAttribute('step') ?? 1);
        const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
        const unit = host.getAttribute('unit') || '';
        const left = host.getAttribute('left') || '';
        const right = host.getAttribute('right') || '';

        const stepDecimals = (String(step).split('.')[1] || '').length;
        const roundStep = n => Number(n.toFixed(Math.max(stepDecimals, 6)));

        function snapToScale(num) {
          if (typeof num !== 'number' || !Number.isFinite(num)) return null;
          const clamped = Math.max(min, Math.min(max, num));
          const steps = Math.round((clamped - min) / step);
          let snapped = roundStep(min + steps * step);
          if (snapped > max + 1e-9) snapped = roundStep(min + (steps - 1) * step);
          if (snapped < min - 1e-9) snapped = min;
          return snapped;
        }

        function validateCarried(num) {
          if (typeof num !== 'number' || !Number.isFinite(num)) return null;
          if (num < min - 1e-9 || num > max + 1e-9) return null;
          return snapToScale(num);
        }

        // Build discrete stop values strictly <= max (e.g. min=0 max=5 step=2 -> [0, 2, 4])
        const stopValues = [];
        if (Number.isInteger(step) && (max - min) / step <= 6.0001) {
          for (let n = min; n <= max + 1e-9; n = roundStep(n + step)) {
            stopValues.push(n);
          }
        }
        const useStops = stopValues.length >= 2 && stopValues.length <= 7;

        const initialAttr = host.getAttribute('value');
        let val =
          initialAttr !== null && initialAttr !== '' && Number.isFinite(Number(initialAttr))
            ? validateCarried(Number(initialAttr))
            : null;

        if (left || right) {
          const poles = el('div', 'ui-range-poles');
          poles.append(
            el('span', '', left ? `${min}${unit} · ${left}` : `${min}${unit}`),
            el('span', '', right ? `${right} · ${max}${unit}` : `${max}${unit}`),
          );
          field.content.appendChild(poles);
        }

        const stopBtns = [];
        let slider = null;
        let numInput = null;
        let clearBtn = null;

        const paint = (skipFocusedInput = false) => {
          for (const { btn, n } of stopBtns) {
            const active = val !== null && Math.abs(val - n) < 1e-9;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
          if (slider) {
            slider.value = val !== null ? String(val) : String(min);
            slider.classList.toggle('is-unset', val === null);
          }
          if (numInput && (!skipFocusedInput || document.activeElement !== numInput)) {
            numInput.value = val !== null ? String(val) : '';
          }
          if (clearBtn) {
            clearBtn.hidden = val === null;
          }
        };

        const commit = (skipFocusedInput = false) => {
          paint(skipFocusedInput);
          field.set(val);
        };

        if (useStops) {
          const stops = el('div', 'ui-range-stops');
          stops.style.gridTemplateColumns = `repeat(${stopValues.length}, minmax(0, 1fr))`;
          for (const n of stopValues) {
            const btn = el('button', 'ui-btn ui-range-stop', unit ? `${n}${unit}` : String(n));
            btn.type = 'button';
            btn.addEventListener('click', () => {
              if (field.locked) return;
              val = val !== null && Math.abs(val - n) < 1e-9 ? null : n;
              commit(false);
            });
            stopBtns.push({ btn, n });
            stops.appendChild(btn);
          }
          field.content.appendChild(stops);
        } else {
          const row = el('div', 'ui-range-slider-row');
          slider = el('input', 'ui-range-slider');
          slider.type = 'range';
          slider.min = String(min);
          slider.max = String(max);
          slider.step = String(step);
          slider.addEventListener('input', () => {
            if (field.locked) return;
            val = snapToScale(Number(slider.value));
            commit(false);
          });

          const numWrap = el('div', 'ui-range-num-wrap');
          numInput = el('input', 'ui-input ui-range-num');
          numInput.type = 'number';
          numInput.min = String(min);
          numInput.max = String(max);
          numInput.step = String(step);
          numInput.placeholder = 'Not set';

          // Never rewrite the focused input mid-keystroke; clamp & snap on change/blur!
          numInput.addEventListener('input', () => {
            if (field.locked) return;
            const raw = numInput.value.trim();
            if (raw === '') {
              val = null;
              commit(true);
              return;
            }
            const parsed = Number(raw);
            if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
              val = snapToScale(parsed);
              commit(true);
            }
          });

          const finalizeNumInput = () => {
            if (field.locked) return;
            const raw = numInput.value.trim();
            if (raw === '') {
              if (val !== null) {
                val = null;
                commit(false);
              } else {
                paint(false);
              }
              return;
            }
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) {
              const snapped = snapToScale(parsed);
              if (snapped !== val) {
                val = snapped;
                commit(false);
              } else {
                paint(false);
              }
            } else {
              paint(false);
            }
          };
          numInput.addEventListener('change', finalizeNumInput);
          numInput.addEventListener('blur', finalizeNumInput);

          numWrap.appendChild(numInput);
          if (unit) numWrap.appendChild(el('span', 'ui-range-unit', unit));

          clearBtn = el('button', 'ui-btn ui-btn-sm ui-btn-ghost', '×');
          clearBtn.type = 'button';
          clearBtn.title = 'Clear value';
          clearBtn.addEventListener('click', () => {
            if (field.locked) return;
            val = null;
            commit(false);
          });

          row.append(slider, numWrap, clearBtn);
          field.content.appendChild(row);
        }

        field.restore = nextVal => {
          val = validateCarried(nextVal);
          field.set(val, { touch: field.isTouched() });
          paint(false);
        };

        field.onLock = locked => {
          for (const { btn } of stopBtns) btn.disabled = locked;
          if (slider) slider.disabled = locked;
          if (numInput) numInput.disabled = locked;
          if (clearBtn) clearBtn.disabled = locked;
        };

        if (val !== null) {
          commit(false);
        } else {
          paint(false);
        }
      },
    },
    true,
  );

  /* ================================================================
   * CORE COMPONENT 4: <ui-text>
   * ================================================================ */
  registerComponent(
    'ui-text',
    {
      needsName: true,
      attrs: ['rows', 'placeholder'],
      mount(host, field) {
        const rows = Number(host.getAttribute('rows') || 3);
        const placeholder = host.getAttribute('placeholder') || 'Write here…';
        const initialAttr = host.getAttribute('value');

        const input = rows === 1 ? el('input', 'ui-input') : el('textarea', 'ui-textarea');
        if (rows === 1) {
          input.type = 'text';
        } else {
          input.rows = Math.max(2, rows);
        }
        input.placeholder = placeholder;

        if (initialAttr !== null) {
          input.value = initialAttr;
        }

        input.addEventListener('input', () => {
          if (field.locked) return;
          const v = input.value;
          field.set(v === '' && initialAttr === null ? null : v);
        });

        field.content.appendChild(input);

        field.restore = val => {
          input.value = typeof val === 'string' ? val : '';
        };
        field.onLock = locked => {
          input.disabled = locked;
        };

        if (initialAttr !== null) {
          field.set(initialAttr);
        }
      },
    },
    true,
  );

  /* ================================================================
   * CORE COMPONENT 5: <ui-canvas>
   * ================================================================ */
  registerComponent(
    'ui-canvas',
    {
      needsName: true,
      attrs: ['src', 'height'],
      mount(host, field) {
        const initialSrc = host.getAttribute('src') || '';
        const initialSrcHash = hashString(initialSrc);
        const customHeight = Number(host.getAttribute('height') || 0);
        const COLORS = [
          { hex: '#ef4444', name: 'Red' },
          { hex: '#3b82f6', name: 'Blue' },
          { hex: '#f59e0b', name: 'Amber' },
          { hex: '#111827', name: 'Ink' },
        ];

        let tool = 'pin'; // 'pin' | 'pen' | 'eraser'
        let color = COLORS[0].hex;
        let widthRatio = 0.0045;
        let bgSrc = initialSrc;
        let bgImg = null;
        let aspectW = 16;
        let aspectH = 10;

        let strokes = [];
        let pins = [];
        let history = [];
        let selectedPinIdx = -1;
        let activeStroke = null;
        let activePointerId = null;
        let pendingPinPointer = null; // { id, clientX, clientY }

        const toolbar = el('div', 'ui-canvas-toolbar');
        const leftGrp = el('div', 'ui-canvas-group');
        const rightGrp = el('div', 'ui-canvas-group');

        const pinToolBtn = el('button', 'ui-btn ui-btn-sm', 'Pin');
        pinToolBtn.type = 'button';
        const penToolBtn = el('button', 'ui-btn ui-btn-sm', 'Pen');
        penToolBtn.type = 'button';
        const eraserToolBtn = el('button', 'ui-btn ui-btn-sm', 'Eraser');
        eraserToolBtn.type = 'button';

        const swatchBtns = COLORS.map(c => {
          const b = el('button', 'ui-swatch');
          b.type = 'button';
          b.title = c.name;
          b.style.background = c.hex;
          b.addEventListener('click', () => {
            color = c.hex;
            if (tool !== 'pen') setTool('pen');
            paintToolbar();
          });
          return { b, hex: c.hex };
        });

        const thinBtn = el('button', 'ui-btn ui-btn-sm', 'Thin');
        thinBtn.type = 'button';
        const thickBtn = el('button', 'ui-btn ui-btn-sm', 'Thick');
        thickBtn.type = 'button';
        thinBtn.addEventListener('click', () => {
          widthRatio = 0.0045;
          paintToolbar();
        });
        thickBtn.addEventListener('click', () => {
          widthRatio = 0.011;
          paintToolbar();
        });
        const strokeGrp = el('span', 'ui-canvas-pair');
        strokeGrp.append(thinBtn, thickBtn);

        leftGrp.append(
          pinToolBtn,
          penToolBtn,
          eraserToolBtn,
          ...swatchBtns.map(s => s.b),
          strokeGrp,
        );

        const undoBtn = el('button', 'ui-btn ui-btn-sm', 'Undo');
        undoBtn.type = 'button';
        const clearBtn = el('button', 'ui-btn ui-btn-sm', 'Clear');
        clearBtn.type = 'button';
        const uploadBtn = el('button', 'ui-btn ui-btn-sm', 'Upload');
        uploadBtn.type = 'button';
        const fileInput = el('input', '');
        fileInput.type = 'file';
        fileInput.accept = 'image/*';
        fileInput.hidden = true;

        rightGrp.append(undoBtn, clearBtn, uploadBtn, fileInput);
        toolbar.append(leftGrp, rightGrp);

        const stage = el('div', 'ui-canvas-stage');
        stage.tabIndex = 0;
        if (!initialSrc && customHeight >= 140 && customHeight <= 1200) {
          stage.style.aspectRatio = 'auto';
          stage.style.height = `${customHeight}px`;
        }

        const bgEl = el('img', 'ui-canvas-bg-img');
        bgEl.alt = '';
        bgEl.hidden = true;

        const inkCanvas = el('canvas', 'ui-canvas-ink');
        const pinsLayer = el('div', 'ui-canvas-pins-layer');
        stage.append(bgEl, inkCanvas, pinsLayer);

        const pinList = el('div', 'ui-pin-list');

        field.content.append(toolbar, stage, pinList);

        function setTool(next) {
          tool = next;
          inkCanvas.classList.toggle('is-drawing', tool === 'pen' || tool === 'eraser');
          paintToolbar();
        }

        function paintToolbar() {
          pinToolBtn.classList.toggle('is-active', tool === 'pin');
          penToolBtn.classList.toggle('is-active', tool === 'pen');
          eraserToolBtn.classList.toggle('is-active', tool === 'eraser');
          for (const s of swatchBtns)
            s.b.classList.toggle('is-active', tool === 'pen' && color === s.hex);
          thinBtn.classList.toggle('is-active', widthRatio < 0.007);
          thickBtn.classList.toggle('is-active', widthRatio >= 0.007);
          undoBtn.disabled = field.locked || history.length === 0;
          clearBtn.disabled = field.locked || (strokes.length === 0 && pins.length === 0);
        }

        function syncCanvasResolution() {
          const rect = stage.getBoundingClientRect();
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const w = Math.max(300, Math.round((rect.width || 640) * dpr));
          const h = Math.max(140, Math.round((rect.height || 400) * dpr));
          if (inkCanvas.width !== w || inkCanvas.height !== h) {
            inkCanvas.width = w;
            inkCanvas.height = h;
          }
          renderInk(inkCanvas.getContext('2d'), inkCanvas.width, inkCanvas.height);
        }

        function renderInk(ctx, w, h) {
          ctx.clearRect(0, 0, w, h);
          const all = activeStroke ? [...strokes, activeStroke] : strokes;
          for (const st of all) {
            if (!st.points || st.points.length === 0) continue;
            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.lineWidth = Math.max(1.5, st.widthRatio * w);
            if (st.tool === 'eraser') {
              ctx.globalCompositeOperation = 'destination-out';
              ctx.strokeStyle = 'rgba(0,0,0,1)';
              ctx.lineWidth = Math.max(8, st.widthRatio * w * 2.6);
            } else {
              ctx.globalCompositeOperation = 'source-over';
              ctx.strokeStyle = st.color || '#ef4444';
            }
            ctx.beginPath();
            const [x0, y0] = st.points[0];
            ctx.moveTo(x0 * w, y0 * h);
            if (st.points.length === 1) {
              ctx.lineTo(x0 * w + 0.1, y0 * h + 0.1);
            } else {
              for (let i = 1; i < st.points.length; i++) {
                ctx.lineTo(st.points[i][0] * w, st.points[i][1] * h);
              }
            }
            ctx.stroke();
            ctx.restore();
          }
        }

        function renumberPins() {
          pins.forEach((p, idx) => {
            p.n = idx + 1;
          });
        }

        function renderPins() {
          pinsLayer.textContent = '';
          pinList.textContent = '';

          pins.forEach((pin, idx) => {
            const marker = el('button', 'ui-pin-marker', String(pin.n));
            marker.type = 'button';
            marker.style.left = `${pin.x * 100}%`;
            marker.style.top = `${pin.y * 100}%`;
            marker.classList.toggle('is-selected', idx === selectedPinIdx);
            marker.addEventListener('click', ev => {
              ev.stopPropagation();
              selectedPinIdx = idx;
              pinsLayer.querySelectorAll('.ui-pin-marker').forEach((m, mi) => {
                m.classList.toggle('is-selected', mi === idx);
              });
              const inp = pinList.querySelector(`[data-pin-idx="${idx}"]`);
              if (inp) inp.focus();
            });
            pinsLayer.appendChild(marker);

            const row = el('div', 'ui-pin-row');
            row.appendChild(el('span', 'ui-pin-num', String(pin.n)));
            const input = el('input', 'ui-input');
            input.type = 'text';
            input.dataset.pinIdx = String(idx);
            input.placeholder = `Note for pin #${pin.n}…`;
            input.value = pin.text || '';
            input.disabled = field.locked;
            input.addEventListener('focus', () => {
              selectedPinIdx = idx;
              pinsLayer.querySelectorAll('.ui-pin-marker').forEach((m, mi) => {
                m.classList.toggle('is-selected', mi === idx);
              });
            });
            input.addEventListener('input', () => {
              pin.text = input.value;
              commit();
            });
            const delBtn = el('button', 'ui-btn ui-btn-sm ui-btn-ghost', '×');
            delBtn.type = 'button';
            delBtn.disabled = field.locked;
            delBtn.title = 'Remove pin';
            delBtn.addEventListener('click', () => {
              if (field.locked) return;
              const removed = pins.splice(idx, 1)[0];
              history.push({ kind: 'remove-pin', pin: removed, idx });
              renumberPins();
              selectedPinIdx = -1;
              renderPins();
              commit();
            });
            row.append(input, delBtn);
            pinList.appendChild(row);
          });
        }

        function loadBackground(src, saveToDraft = false) {
          bgSrc = src || '';
          if (!bgSrc) {
            bgImg = null;
            bgEl.hidden = true;
            bgEl.removeAttribute('src');
            aspectW = 16;
            aspectH = 10;
            if (customHeight >= 140 && customHeight <= 1200) {
              stage.style.aspectRatio = 'auto';
              stage.style.height = `${customHeight}px`;
            } else {
              stage.style.height = '';
              stage.style.aspectRatio = '16 / 10';
            }
            syncCanvasResolution();
            if (saveToDraft) commit();
            return;
          }
          const expectedSrc = bgSrc;
          const applyDisplayUrl = displayUrl => {
            if (bgSrc !== expectedSrc || !displayUrl) return;
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => {
              if (bgSrc !== expectedSrc) return;
              bgImg = img;
              aspectW = img.naturalWidth || 16;
              aspectH = img.naturalHeight || 10;
              stage.style.height = '';
              stage.style.aspectRatio = `${aspectW} / ${aspectH}`;
              bgEl.src = displayUrl;
              bgEl.hidden = false;
              syncCanvasResolution();
              if (saveToDraft) commit();
            };
            img.src = displayUrl;
          };
          if (expectedSrc.startsWith('iui-asset://')) {
            void resolveAssetDisplayUrl(expectedSrc).then(applyDisplayUrl);
          } else {
            applyDisplayUrl(expectedSrc);
          }
        }

        function hasContent() {
          return strokes.length > 0 || pins.length > 0 || (bgSrc && bgSrc !== initialSrc);
        }

        field.isEmpty = () => !hasContent();
        field.hasBinaryData = () => strokes.length > 0 || Boolean(bgSrc && bgSrc !== initialSrc);

        function commit() {
          paintToolbar();
          field.setInternal({
            srcHash: initialSrcHash,
            strokes: deepClone(strokes),
            pins: deepClone(pins),
            uploadedBg: bgSrc && bgSrc !== initialSrc ? bgSrc : null,
          });
          if (!hasContent()) {
            field.set(null);
          } else {
            field.set({
              image: null,
              pins: pins.map(p => ({
                n: p.n,
                x: Number(p.x.toFixed(4)),
                y: Number(p.y.toFixed(4)),
                text: (p.text || '').trim(),
              })),
            });
          }
        }

        function exportCompositeDataUrl() {
          if (!hasContent()) return null;
          let outW = 1280;
          let outH = Math.round((outW * aspectH) / aspectW);
          if (bgImg && bgImg.naturalWidth > 0 && bgImg.naturalHeight > 0) {
            outW = bgImg.naturalWidth;
            outH = bgImg.naturalHeight;
          }
          // Cap total pixels (~2M px) and both dimensions so tall screenshots never exceed server limits
          const maxDim = 1600;
          const maxPixels = 2_000_000;
          const dimScale = Math.min(1, maxDim / Math.max(outW, outH));
          outW = Math.max(1, Math.round(outW * dimScale));
          outH = Math.max(1, Math.round(outH * dimScale));
          if (outW * outH > maxPixels) {
            const pxScale = Math.sqrt(maxPixels / (outW * outH));
            outW = Math.max(1, Math.round(outW * pxScale));
            outH = Math.max(1, Math.round(outH * pxScale));
          }

          const out = document.createElement('canvas');
          out.width = outW;
          out.height = outH;
          const ctx = out.getContext('2d');

          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, outW, outH);
          if (bgImg) {
            ctx.drawImage(bgImg, 0, 0, outW, outH);
          }

          if (strokes.length > 0) {
            const inkLayer = document.createElement('canvas');
            inkLayer.width = outW;
            inkLayer.height = outH;
            renderInk(inkLayer.getContext('2d'), outW, outH);
            ctx.drawImage(inkLayer, 0, 0);
          }

          const radius = Math.max(13, Math.round(Math.min(outW, outH) * 0.02));
          for (const pin of pins) {
            const px = pin.x * outW;
            const py = pin.y * outH;
            ctx.save();
            ctx.beginPath();
            ctx.arc(px, py, radius, 0, Math.PI * 2);
            ctx.fillStyle = '#ef4444';
            ctx.fill();
            ctx.lineWidth = Math.max(2, radius * 0.16);
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();
            ctx.fillStyle = '#ffffff';
            ctx.font = `700 ${Math.round(radius * 1.1)}px system-ui, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(pin.n), px, py + 0.5);
            ctx.restore();
          }

          // Prefer crisp PNG, gracefully fall back to JPEG for noisy photos exceeding ~4.5 MiB
          const png = out.toDataURL('image/png');
          if (png.length <= 6_000_000) return png;
          const jpg = out.toDataURL('image/jpeg', 0.86);
          if (jpg.length <= 6_000_000) return jpg;
          return out.toDataURL('image/jpeg', 0.72);
        }

        field.serializeForSubmit = async () => {
          if (!hasContent()) return null;
          return {
            image: exportCompositeDataUrl(),
            pins: pins.map(p => ({
              n: p.n,
              x: Number(p.x.toFixed(4)),
              y: Number(p.y.toFixed(4)),
              text: (p.text || '').trim(),
            })),
          };
        };

        function normalizedPoint(ev) {
          const rect = inkCanvas.getBoundingClientRect();
          const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / (rect.width || 1)));
          const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / (rect.height || 1)));
          return [Number(x.toFixed(4)), Number(y.toFixed(4))];
        }

        inkCanvas.addEventListener('pointerdown', ev => {
          if (field.locked) return;
          if (ev.button !== 0 && ev.pointerType === 'mouse') return;

          if (tool === 'pin') {
            // Track start point so click handler ignores drags/scrolls (> 8px)
            pendingPinPointer = {
              id: ev.pointerId,
              clientX: ev.clientX,
              clientY: ev.clientY,
              moved: false,
            };
            return;
          }

          if (activePointerId !== null) return;
          ev.preventDefault();
          activePointerId = ev.pointerId;
          try {
            inkCanvas.setPointerCapture(ev.pointerId);
          } catch {}
          activeStroke = {
            tool,
            color,
            widthRatio,
            points: [normalizedPoint(ev)],
          };
          syncCanvasResolution();
        });

        inkCanvas.addEventListener('pointermove', ev => {
          if (pendingPinPointer && ev.pointerId === pendingPinPointer.id) {
            const dx = ev.clientX - pendingPinPointer.clientX;
            const dy = ev.clientY - pendingPinPointer.clientY;
            if (Math.hypot(dx, dy) > 8) {
              pendingPinPointer.moved = true;
            }
          }
          if (!activeStroke || ev.pointerId !== activePointerId || field.locked) return;
          ev.preventDefault();
          activeStroke.points.push(normalizedPoint(ev));
          renderInk(inkCanvas.getContext('2d'), inkCanvas.width, inkCanvas.height);
        });

        inkCanvas.addEventListener('pointerup', ev => {
          if (pendingPinPointer && ev.pointerId === pendingPinPointer.id) {
            const dx = ev.clientX - pendingPinPointer.clientX;
            const dy = ev.clientY - pendingPinPointer.clientY;
            if (Math.hypot(dx, dy) > 8) pendingPinPointer.moved = true;
            return;
          }

          if (activeStroke && ev.pointerId === activePointerId) {
            strokes.push(activeStroke);
            history.push({ kind: 'add-stroke' });
            activeStroke = null;
            activePointerId = null;
            renderInk(inkCanvas.getContext('2d'), inkCanvas.width, inkCanvas.height);
            commit();
          }
        });

        // Place & focus pin on `click` (after synthetic touch click resolves so focusing never causes click-through)
        inkCanvas.addEventListener('click', ev => {
          const tap = pendingPinPointer;
          pendingPinPointer = null;
          if (field.locked || tool !== 'pin') return;
          if (tap && tap.moved) return;
          const pt = normalizedPoint(ev);
          pins.push({ n: pins.length + 1, x: pt[0], y: pt[1], text: '' });
          history.push({ kind: 'add-pin' });
          selectedPinIdx = pins.length - 1;
          renderPins();
          commit();
          const inp = pinList.querySelector(`[data-pin-idx="${selectedPinIdx}"]`);
          if (inp) inp.focus();
        });

        inkCanvas.addEventListener('pointercancel', ev => {
          if (pendingPinPointer && ev.pointerId === pendingPinPointer.id) {
            pendingPinPointer = null;
          }
          if (activeStroke && ev.pointerId === activePointerId) {
            activeStroke = null;
            activePointerId = null;
            renderInk(inkCanvas.getContext('2d'), inkCanvas.width, inkCanvas.height);
          }
        });

        pinToolBtn.addEventListener('click', () => setTool('pin'));
        penToolBtn.addEventListener('click', () => setTool('pen'));
        eraserToolBtn.addEventListener('click', () => setTool('eraser'));

        undoBtn.addEventListener('click', () => {
          if (field.locked || history.length === 0) return;
          const last = history.pop();
          if (last.kind === 'add-stroke') {
            strokes.pop();
            renderInk(inkCanvas.getContext('2d'), inkCanvas.width, inkCanvas.height);
          } else if (last.kind === 'add-pin') {
            pins.pop();
            renumberPins();
            renderPins();
          } else if (last.kind === 'remove-pin') {
            pins.splice(last.idx, 0, last.pin);
            renumberPins();
            renderPins();
          } else if (last.kind === 'clear') {
            strokes = last.strokes;
            pins = last.pins;
            renumberPins();
            renderInk(inkCanvas.getContext('2d'), inkCanvas.width, inkCanvas.height);
            renderPins();
          }
          commit();
        });

        clearBtn.addEventListener('click', () => {
          if (field.locked || (strokes.length === 0 && pins.length === 0)) return;
          history.push({ kind: 'clear', strokes: deepClone(strokes), pins: deepClone(pins) });
          strokes = [];
          pins = [];
          selectedPinIdx = -1;
          renderInk(inkCanvas.getContext('2d'), inkCanvas.width, inkCanvas.height);
          renderPins();
          commit();
        });

        async function handleUploadedFile(f) {
          if (!f) return;
          const reader = new FileReader();
          reader.onload = async () => {
            const raw = String(reader.result || '');
            const scaled = await downscaleImageDataUrl(raw, 2048);
            loadBackground(scaled, true);
          };
          reader.readAsDataURL(f);
        }

        uploadBtn.addEventListener('click', () => {
          if (!field.locked) fileInput.click();
        });
        fileInput.addEventListener('change', () => {
          const f = fileInput.files && fileInput.files[0];
          fileInput.value = '';
          void handleUploadedFile(f);
        });

        stage.addEventListener('paste', ev => {
          if (field.locked) return;
          const items = ev.clipboardData && ev.clipboardData.items;
          if (!items) return;
          for (const item of items) {
            if (item.type && item.type.startsWith('image/')) {
              const f = item.getAsFile();
              if (!f) continue;
              ev.preventDefault();
              void handleUploadedFile(f);
              return;
            }
          }
        });

        if (typeof ResizeObserver !== 'undefined') {
          new ResizeObserver(() => syncCanvasResolution()).observe(stage);
        }

        field.restore = (val, meta) => {
          const internal = meta?.internal;
          // If carrying forward from a previous round and `src` screenshot changed, drop old annotations!
          if (
            meta?.fromPrevRound &&
            internal &&
            internal.srcHash !== undefined &&
            internal.srcHash !== initialSrcHash
          ) {
            strokes = [];
            pins = [];
            field.setInternal(null);
            field.set(null, { touch: false });
            syncCanvasResolution();
            renderPins();
            paintToolbar();
            return;
          }

          if (internal && typeof internal === 'object') {
            strokes = Array.isArray(internal.strokes) ? deepClone(internal.strokes) : [];
            pins = Array.isArray(internal.pins) ? deepClone(internal.pins) : [];
            renumberPins();
            if (internal.uploadedBg) loadBackground(internal.uploadedBg, false);
          } else if (val && typeof val === 'object' && Array.isArray(val.pins)) {
            pins = deepClone(val.pins);
            renumberPins();
          }
          syncCanvasResolution();
          renderPins();
          paintToolbar();
        };

        field.onLock = locked => {
          pinToolBtn.disabled = locked;
          penToolBtn.disabled = locked;
          eraserToolBtn.disabled = locked;
          thinBtn.disabled = locked;
          thickBtn.disabled = locked;
          uploadBtn.disabled = locked;
          for (const s of swatchBtns) s.b.disabled = locked;
          // Toggle disabled in-place so focus & typing are never interrupted
          pinList.querySelectorAll('input, button').forEach(node => {
            node.disabled = locked;
          });
          paintToolbar();
        };

        setTool('pin');
        if (initialSrc) {
          loadBackground(initialSrc, false);
        } else {
          syncCanvasResolution();
        }
      },
    },
    true,
  );

  /* ================================================================
   * OPTIONAL STOCK SUBMIT: <ui-submit>
   * ================================================================ */
  registerComponent(
    'ui-submit',
    {
      noShell: true,
      attrs: ['label', 'no-message', 'placeholder'],
      mount(host) {
        const defaultLabel = host.getAttribute('label') || 'Send to agent';
        const hideMessage = host.hasAttribute('no-message');
        const placeholder = host.getAttribute('placeholder') || 'Anything else? (optional)';

        const wrap = el('div', 'ui-submit-wrap');

        let msgBox = null;
        if (!hideMessage) {
          msgBox = el('textarea', 'ui-textarea');
          msgBox.rows = 2;
          msgBox.placeholder = placeholder;
          msgBox.value = message;
          msgBox.addEventListener('input', () => {
            dirtyMessage = true;
            message = msgBox.value;
            emitChange(null);
            scheduleDraft();
          });
          wrap.appendChild(msgBox);
        }

        const bar = el('div', 'ui-submit-bar');
        const draftNote = el('span', 'ui-draft-note', '');

        const primaryBtn = el('button', 'ui-btn ui-btn-primary', defaultLabel);
        primaryBtn.type = 'button';

        bar.append(draftNote, primaryBtn);
        wrap.appendChild(bar);
        host.textContent = '';
        host.appendChild(wrap);

        primaryBtn.addEventListener('click', () => {
          void (async () => {
            if (isLocked() || status.submitting) return;
            if (status.conn === 'connecting' || inFlightProbe) {
              await probeAndHydrate();
              if (isLocked() || status.submitting) return;
            }
            if (status.conn !== 'connected' && !canSubmitViaNativeT3()) {
              await doCopyAnswers(primaryBtn);
              return;
            }
            await submitFlow(undefined, { force: status.forceSubmitPending });
          })();
        });

        function resolveSubmitLabel() {
          if (status.forceSubmitPending) return 'Send anyway';
          if (typeof customSubmitLabel === 'function') {
            try {
              return String(customSubmitLabel(buildAnswersSnapshot()) || defaultLabel);
            } catch {
              return defaultLabel;
            }
          }
          if (typeof customSubmitLabel === 'string' && customSubmitLabel) return customSubmitLabel;
          return defaultLabel;
        }

        function render() {
          if (msgBox) {
            if (msgBox.value !== message) msgBox.value = message;
            msgBox.disabled = isLocked();
          }

          if (status.roundStatus === 'superseded') {
            draftNote.textContent = '';
            primaryBtn.textContent = 'Replaced';
            primaryBtn.disabled = true;
            return;
          }

          if (status.roundStatus === 'submitted') {
            draftNote.textContent = '';
            primaryBtn.textContent = 'Sent';
            primaryBtn.disabled = true;
            return;
          }

          draftNote.textContent = status.draftState || '';

          if (status.submitting) {
            primaryBtn.textContent = 'Sending…';
            primaryBtn.disabled = true;
            return;
          }

          if (
            status.conn === 'connected' ||
            status.conn === 'connecting' ||
            canSubmitViaNativeT3()
          ) {
            primaryBtn.textContent = resolveSubmitLabel();
            primaryBtn.disabled = false;
          } else {
            primaryBtn.textContent = 'Copy answers';
            primaryBtn.disabled = false;
          }
        }

        statusListeners.add(render);
        changeListeners.add(render);
        render();
      },
    },
    true,
  );

  /* ---------- Lifecycle Bootstrapping ---------- */
  onReady(() => {
    const bgVar = getComputedStyle(document.documentElement)
      .getPropertyValue('--background')
      .trim();
    if (!bgVar) {
      document.documentElement.dataset.iuiStandalone = '1';
    }

    const root = document.getElementById('iui-root');
    if (root) root.dataset.iuiStatus = status.roundStatus;
    ensureSystemBar();

    // Detect unknown core tags AND undefined custom elements with `name` (e.g. forgotten --use)
    for (const node of document.querySelectorAll('*')) {
      const tag = node.tagName.toLowerCase();
      if (
        tag.startsWith('ui-') &&
        tag !== 'ui-option' &&
        tag !== 'ui-item' &&
        !definedTags.has(tag)
      ) {
        reportDevError(`Unknown core tag <${tag}>.`);
      } else if (
        tag.includes('-') &&
        !tag.startsWith('ui-') &&
        node.hasAttribute('name') &&
        !customElements.get(tag)
      ) {
        reportDevError(`Undefined custom element <${tag}>: did you forget --use?`);
      }
    }
    renderDevErrors();

    setTimeout(() => {
      void probeAndHydrate();
    }, 0);

    window.addEventListener('pagehide', () => {
      if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      if (hasUnsavedLocalEdits() && status.online && !isLocked()) {
        void flushDraft(localSeq, true, false);
      }
    });

    const recheck = () => {
      if (document.visibilityState === 'visible' && !isLocked() && status.everConnected) {
        void probeAndHydrate();
      }
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);

    setInterval(() => {
      if (document.visibilityState === 'visible' && !isLocked() && status.everConnected) {
        if (!activeTransport) {
          void probeAndHydrate();
          return;
        }
        void probeCandidate(activeTransport).then(probe => {
          if (probe.outcome !== 'ok') {
            void probeAndHydrate();
          } else if (!status.online || hasUnsavedLocalEdits()) {
            void probeAndHydrate();
          }
        });
      }
    }, 20000);
  });
})();
