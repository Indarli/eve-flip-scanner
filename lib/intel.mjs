// Интел: разбор локальных чат-логов EVE, сопоставление с ESI/zKillboard.
// Локацию чужих персонажей ESI не отдаёт — используем упоминания в чате + zKill.

import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./store.mjs";

const CHAT_DIR = path.join(process.env.USERPROFILE || process.env.HOME || ".", "Documents", "EVE", "logs", "Chatlogs");
const TAIL_BYTES = 32 * 1024;
const MAX_MESSAGE_AGE = 45 * 60_000;
const RECENT_MS = 20 * 60_000;
const CHANNEL_CONTEXT_MS = 5 * 60_000;

const STOPWORDS = new Set(
  `in on at the a an and or to from with for is are was were be been being this that these those
   gate gates jump jumps jumping dock docked undock undocking clear clr copy paste wtb wts wtt
   lol lmao gf o7 hi hello hey yes no not now here there they them we you i he she it
   ess sure status sisters combat scanner probe
   все всё это что как где кто там тут уже еще ещё или но да нет привет пока
   гейт гейте гейта прыжок прыжки прыгает док дока доке копия паста
   + - -- ... ..`.split(/\s+/)
);

// словосочетания, которые не являются ни пилотами, ни кораблями
const PHRASE_STOPWORDS = ["sisters combat", "combat scanner", "scanner probe"];

const normSystem = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/\*+$/g, "")
    .replace(/[.,!?;:]+$/g, "")
    .trim();

function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function parseLogName(file) {
  const base = file.replace(/\.txt$/i, "");
  const parts = base.split("_");
  if (parts.length < 4) return null;
  const charId = parts[parts.length - 1];
  const time = parts[parts.length - 2];
  const date = parts[parts.length - 3];
  if (!/^\d{8}$/.test(date) || !/^\d{6}$/.test(time) || !/^\d+$/.test(charId)) return null;
  return { channel: parts.slice(0, -3).join("_"), date, time, charId: Number(charId) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class IntelService {
  constructor({ esi, auth, getConfig, dataDir }) {
    this.esi = esi;
    this.auth = auth;
    this.getConfig = getConfig;
    this.dataDir = dataDir;
    this.systems = new Map();
    this.systemByName = new Map();
    this.systemByNameRaw = new Map();
    this.ready = false;
    this.resolveCache = new Map(); // lower name -> {characters, types, systems, ts}
    this.pilots = new Map(); // key nameLower -> pilot
    this.events = new Map(); // key channel|ts|system -> событие сообщения (одна строка интела)
    this.own = new Map(); // characterId -> {id, name, systemId, systemName, updatedAt}
    this.offsets = new Map();
    this.channelStats = new Map(); // channel -> {files, messages, lastAt}
    this.pending = []; // {msg, candidates}
    this.nameQueue = [];
    this.nameQueued = new Set();
    this.messageCount = 0;
    this.lastMessageAt = null;
    this.zkillQueue = new Set();
    this.zkillBusy = false;
    this.lastZkillAt = 0;
    this.zkillStats = { ok: 0, fail: 0, error: null, ticks: 0, targets: 0 };
    this.typeNames = new Set();
    this.shipCache = new Map();
    this.routeCache = new Map();
    this.regions = new Map();
    this.regionPending = new Set();
    this.lastOwnPoll = 0;
    this.timer = null;
    this.resolving = false;
    this.soundFile = null;
  }

  get cfg() {
    return this.getConfig().intel || {};
  }

  get chatDir() {
    return this.cfg.chatDir || CHAT_DIR;
  }

  get selectedChannels() {
    return new Set(this.cfg.channels || []);
  }

  get threshold() {
    return Number(this.cfg.threshold) || 5;
  }

  get recentMs() {
    const minutes = Number(this.cfg.recentMinutes) || 30;
    return Math.min(24 * 60, Math.max(2, minutes)) * 60_000;
  }

  async init() {
    await this.loadSystems();
    this.loadSound();
    this.ready = true;
    this.scanFiles(true);
    this.timer = setInterval(() => {
      try {
        this.scanFiles(false);
        this.pollOwn();
        this.processZkill();
        this.prune();
      } catch (e) {
        console.log(`[intel] tick error: ${e.message}`);
      }
    }, 1500);
    this.pollOwn();
  }

  loadSound() {
    const p = path.join(this.dataDir, "intel-sound");
    for (const ext of [".mp3", ".wav", ".ogg", ".m4a"]) {
      if (fs.existsSync(p + ext)) {
        this.soundFile = p + ext;
        return;
      }
    }
  }

  saveSound(dataUrl) {
    const m = /^data:audio\/([a-z0-9.+-]+);base64,(.+)$/i.exec(String(dataUrl || ""));
    if (!m) throw new Error("Ожидается аудиофайл (data:audio/...;base64)");
    const ext = m[1].includes("mpeg") ? ".mp3" : `.${m[1].replace("x-", "")}`;
    const buf = Buffer.from(m[2], "base64");
    if (buf.length > 2_000_000) throw new Error("Файл больше 2 МБ");
    const file = path.join(this.dataDir, "intel-sound" + ext);
    for (const e of [".mp3", ".wav", ".ogg", ".m4a"]) {
      try {
        fs.unlinkSync(path.join(this.dataDir, "intel-sound" + e));
      } catch {}
    }
    fs.writeFileSync(file, buf);
    this.soundFile = file;
    return ext;
  }

  async loadSystems() {
    const file = path.join(this.dataDir, "intel-systems.json");
    const cache = readJson(file, null);
    if (cache?.systems?.length && Date.now() - cache.ts < 7 * 24 * 3600_000) {
      this.#applySystems(cache.systems);
      return;
    }
    const ids = await this.esi.get("/universe/systems/?datasource=tranquility");
    const systems = [];
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      const names = await this.esi.post("/universe/names/?datasource=tranquility", chunk);
      for (const n of names || []) {
        if (n.category === "solar_system") systems.push({ id: n.id, name: n.name });
      }
    }
    writeJson(file, { ts: Date.now(), systems });
    this.#applySystems(systems);
  }

  #applySystems(systems) {
    this.systems = new Map(systems.map((s) => [s.id, s]));
    this.systemByName = new Map();
    for (const s of systems) {
      const key = normSystem(s.name);
      this.systemByName.set(key, s.id);
      this.systemByNameRaw.set(s.name.toLowerCase(), s.id);
    }
  }

  encodingOf(file) {
    if (!this.encodings) this.encodings = new Map();
    if (this.encodings.has(file)) return this.encodings.get(file);
    let enc = "utf8";
    try {
      const fd = fs.openSync(file, "r");
      const b = Buffer.alloc(2);
      fs.readSync(fd, b, 0, 2, 0);
      fs.closeSync(fd);
      if (b[0] === 0xff && b[1] === 0xfe) enc = "utf16le";
      else if (b[0] === 0xfe && b[1] === 0xff) enc = "utf16be";
    } catch {
      /* оставим utf8 */
    }
    this.encodings.set(file, enc);
    return enc;
  }

  // ---------------------------------------------------------------- files

  scanFiles(initial = false) {
    const dir = this.chatDir;
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".txt"));
    } catch {
      return;
    }

    const selected = this.selectedChannels;
    if (!selected.size) return;

    for (const file of files) {
      const info = parseLogName(file);
      if (!info) continue;
      if (!selected.has(info.channel)) continue;

      const full = path.join(dir, file);
      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        continue;
      }

      let offset = this.offsets.get(full);
      if (offset === undefined) {
        // новый файл (новая сессия чата) — читаем его хвост, а не пропускаем
        offset = Math.max(0, size - (initial ? TAIL_BYTES : 16 * 1024));
        this.offsets.set(full, offset);
      }
      if (size < offset) offset = 0;
      if (size === offset) continue;

      let text = "";
      try {
        const fd = fs.openSync(full, "r");
        const len = size - offset;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, offset);
        fs.closeSync(fd);
        const enc = this.encodingOf(full);
        if (enc === "utf16le") {
          const aligned = offset % 2 === 0 ? buf : buf.subarray(1);
          text = aligned.toString("utf16le");
        } else if (enc === "utf16be") {
          const aligned = offset % 2 === 0 ? buf : buf.subarray(1);
          const swapped = Buffer.from(aligned);
          swapped.swap16();
          text = swapped.toString("utf16le");
        } else {
          text = buf.toString("utf8");
        }
      } catch {
        continue;
      }
      this.offsets.set(full, size);

      let dropFirst = false;
      if (offset > 0) {
        // первая строка обрезана только если перед смещением нет перевода строки
        try {
          const fd2 = fs.openSync(full, "r");
          const prev = Buffer.alloc(2);
          fs.readSync(fd2, prev, 0, 2, Math.max(0, offset - 2));
          fs.closeSync(fd2);
          const enc = this.encodingOf(full);
          const tail = enc === "utf8" ? prev.toString("utf8") : prev.toString("utf16le");
          dropFirst = !tail.includes("\n") && !tail.includes("\r");
        } catch {
          dropFirst = true;
        }
      }

      let lines = text.split(/\r?\n/);
      if (dropFirst) lines = lines.slice(1);

      for (const raw of lines) {
        const line = stripBom(raw);
        const m = /^\[\s*(\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}:\d{2})\s*\]\s*(.+?)\s*>\s?(.*)$/.exec(line);
        if (!m) continue;
        const sender = m[2].trim();
        if (/^(Система EVE|EVE System)$/i.test(sender)) continue;
        const ts = Date.parse(m[1].replace(/\./g, "-").replace(" ", "T") + "Z");
        if (!Number.isFinite(ts) || Date.now() - ts > this.recentMs) continue; // интел — только «сейчас»
        this.handleMessage({ ts, channel: info.channel, sender, text: m[3] });
      }

      const stat = this.channelStats.get(info.channel) || { files: 0, messages: 0, lastAt: 0 };
      stat.files += 0;
      this.channelStats.set(info.channel, stat);
    }
  }

  /**
   * Очистка системы по сообщению clr: события не удаляются, а помечаются зачёркнутыми
   * (clearedAt) — в веб-интерфейсе строки остаются, но показываются зачёркнутыми.
   */
  clearSystem(systemId) {
    const id = Number(systemId);
    for (const e of this.events.values()) {
      if (Number(e.systemId) === id && !e.clearedAt) e.clearedAt = Date.now();
    }
  }

  handleMessage(msg) {
    if (!msg.text || msg.text.length > 400) return;

    // служебные сообщения локального канала: «Канал изменен на Локальный: ABC-123*»
    if (/^(Канал изменен|Channel changed)/i.test(msg.text)) {
      const { systems } = this.parseText(msg.text);
      if (systems[0]) {
        if (!this.channelContext) this.channelContext = new Map();
        this.channelContext.set(msg.channel, { systemId: systems[0], ts: Date.now() });
      }
      return;
    }
    if (/(has joined|has left|joined the .*channel|left the .*channel)/i.test(msg.text)) return;

    this.messageCount += 1;
    this.lastMessageAt = msg.ts || Date.now();

    const stat = this.channelStats.get(msg.channel) || { files: 0, messages: 0, lastAt: 0 };
    stat.messages += 1;
    stat.lastAt = Math.max(stat.lastAt, msg.ts || Date.now());
    this.channelStats.set(msg.channel, stat);

    const { systems, candidates } = this.parseText(msg.text);

    let systemId = systems[0] || null;
    if (!systemId) {
      const ctx = this.channelContext?.get(msg.channel);
      if (ctx && Date.now() - ctx.ts < CHANNEL_CONTEXT_MS) systemId = ctx.systemId;
    } else {
      if (!this.channelContext) this.channelContext = new Map();
      this.channelContext.set(msg.channel, { systemId, ts: Date.now() });
    }

    // «33-JRO clr» — очистить систему целиком
    if (/\b(clr|clear)\b/i.test(msg.text)) {
      if (systemId) this.clearSystem(systemId);
      return;
    }

    if (!candidates.length) return;

    const extraMatch = /(?:^|\s)\+(\d{1,3})(?=\s|$)/.exec(msg.text) || /\b(\d{1,3})\+(?=\s|$)/.exec(msg.text);
    const extra = extraMatch ? Number(extraMatch[1]) : 0;

    const pending = { msg, systemId, candidates, extra };
    // сразу показываем то, что уже есть в кэше имён — не ждём полного резолва
    this.applyMessage(pending);

    const unresolved = candidates.filter((c) => !this.resolveCache.has(c.toLowerCase()));
    if (!unresolved.length) return;
    this.pending.push(pending);
    for (const c of unresolved) {
      if (this.nameQueued.has(c)) continue;
      this.nameQueued.add(c);
      this.nameQueue.push(c); // новые имена — в конец, обрабатываются первыми (LIFO)
    }
    if (this.pending.length > 400) this.pending.splice(0, this.pending.length - 400);
    if (this.nameQueue.length > 8000) {
      const dropped = this.nameQueue.splice(0, this.nameQueue.length - 8000);
      for (const d of dropped) this.nameQueued.delete(d);
    }
    this.scheduleResolve();
  }

  parseText(text) {
    const tokens = text
      .replace(/[()[\]{}"”“]/g, " ")
      .split(/\s+/)
      .filter(Boolean);
    const lower = tokens.map((t) => t.toLowerCase());
    const blocked = new Set();
    for (let i = 0; i < tokens.length; i += 1) {
      for (const phrase of PHRASE_STOPWORDS) {
        const parts = phrase.split(" ");
        if (lower.slice(i, i + parts.length).join(" ") === phrase) {
          for (let k = 0; k < parts.length; k += 1) blocked.add(i + k);
        }
      }
    }
    const systems = [];
    const used = new Set();

    for (let i = 0; i < tokens.length; i += 1) {
      if (used.has(i)) continue;
      for (let n = 3; n >= 1; n -= 1) {
        const phrase = tokens.slice(i, i + n).join(" ");
        const key = normSystem(phrase);
        const id = this.systemByName.get(key);
        if (id) {
          systems.push(id);
          for (let k = 0; k < n; k += 1) used.add(i + k);
          break;
        }
      }
    }

    const clean = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (used.has(i) || blocked.has(i)) continue;
      const t = tokens[i].replace(/^[*]+|[*.,!?;:]+$/g, "");
      if (!t) continue;
      if (/^\d+[+x]?$/.test(t)) continue;
      if (t.length < 3 || t.length > 28) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9'’.\- ]*$/.test(t)) continue; // имена в EVE латиницей
      if (!/[A-Za-z]/.test(t)) continue;
      if (STOPWORDS.has(t.toLowerCase())) continue;
      clean.push(t);
    }

    // кандидаты: 1–2 слова подряд
    const candidates = new Set();
    for (let i = 0; i < clean.length; i += 1) {
      for (let n = 1; n <= 2; n += 1) {
        const phrase = clean.slice(i, i + n).join(" ");
        if (phrase.length < 3 || phrase.length > 40) break;
        candidates.add(phrase);
      }
    }

    return { systems, candidates: [...candidates].slice(0, 40) };
  }

  scheduleResolve() {
    if (this.resolving) return;
    this.resolving = true;
    setTimeout(async () => {
      try {
        // LIFO: сначала самые свежие имена, чтобы новый пилот не ждал бэклог
        const chunk = this.nameQueue.splice(-500);
        for (const n of chunk) this.nameQueued.delete(n);
        if (chunk.length) {
          try {
            const res = await this.esi.post("/universe/ids/?datasource=tranquility", chunk);
            const byName = new Map();
            const typeByName = new Map();
            for (const c of res?.characters || []) byName.set(c.name.toLowerCase(), { kind: "character", ...c });
            for (const t of res?.inventory_types || []) {
              const k = t.name.toLowerCase();
              typeByName.set(k, t);
              this.typeNames.add(k);
              if (!byName.has(k)) byName.set(k, { kind: "type", ...t });
            }
            for (const s of res?.systems || []) byName.set(s.name.toLowerCase(), { kind: "system", ...s });
            for (const n of chunk) {
              const key = n.toLowerCase();
              this.resolveCache.set(key, {
                hit: byName.get(key) || null,
                type: typeByName.get(key) || null,
                ts: Date.now(),
              });
            }
          } catch (e) {
            this.lastResolveError = e.message;
            for (const n of chunk) this.resolveCache.set(n.toLowerCase(), { hit: null, ts: Date.now() });
          }
          await sleep(700);
        }
        const still = [];
        for (const p of this.pending) {
          if (p.candidates.some((c) => !this.resolveCache.has(c.toLowerCase()))) still.push(p);
          else this.applyMessage(p);
        }
        this.pending = still;
      } finally {
        this.resolving = false;
        if (this.pending.length || this.nameQueue.length) this.scheduleResolve();
      }
    }, 120);
  }

  /** Является ли тип кораблём (категория 6), а не модулем/скином/предметом. */
  async isShipType(typeId) {
    if (this.shipCache.has(typeId)) return this.shipCache.get(typeId);
    try {
      const t = await this.esi.get(`/universe/types/${typeId}/`);
      const g = t?.group_id ? await this.esi.get(`/universe/groups/${t.group_id}/`) : null;
      const ok = g?.category_id === 6;
      this.shipCache.set(typeId, ok);
      return ok;
    } catch {
      this.shipCache.set(typeId, false);
      return false;
    }
  }

  applyMessage({ msg, systemId, candidates, extra = 0 }) {
    this.debug = this.debug || { applied: 0, charHits: 0, sample: [] };
    this.debug.applied += 1;
    if (this.debug.sample.length < 12) this.debug.sample.push({ text: msg.text.slice(0, 80), candidates: candidates.slice(0, 6) });

    const now = msg.ts || Date.now();
    let shipCandidate = null;
    for (const c of candidates) {
      const r = this.resolveCache.get(c.toLowerCase());
      // тип может совпадать с ником персонажа (например, Deluge) — берём именно тип
      if (r?.type) shipCandidate = r.type;
    }

    // из одинаковых совпадений («Delias» и «Delias Salmetti») оставляем самое длинное имя
    const hits = [];
    for (const c of candidates) {
      const r = this.resolveCache.get(c.toLowerCase())?.hit;
      if (r?.kind === "character") hits.push(r);
    }
    const uniq = new Map(hits.map((h) => [h.name.toLowerCase(), h]));
    // названия кораблей/предметов не считаем пилотами (иначе «Rifter» и «Shuttle» становятся персонажами)
    let bestHits = [...uniq.values()].filter((h) => !this.typeNames.has(h.name.toLowerCase()));
    bestHits = bestHits.filter(
      (h) =>
        ![...uniq.values()].some(
          (o) => o.name.length > h.name.length && o.name.toLowerCase().includes(h.name.toLowerCase())
        )
    );

    // одно сообщение = одно событие: несколько ников в одной ячейке + «+N»
    const ekey = `${msg.channel}|${now}|${systemId || 0}`;
    let ev = this.events.get(ekey);
    if (!ev) {
      ev = { key: ekey, ts: now, channel: msg.channel, systemId, ship: null, extra: 0, names: new Map() };
      this.events.set(ekey, ev);
      // прогреваем маршруты сразу, не дожидаясь следующего снапшота
      if (systemId) {
        for (const o of this.own.values()) {
          if (o.online === true && o.systemId) this.jumpsCached(o.systemId, systemId);
        }
      }
    }
    if (shipCandidate) {
      const applyShip = (name) => {
        if (name) ev.ship = name;
      };
      const cached = this.shipCache.get(shipCandidate.id);
      if (cached === true) applyShip(shipCandidate.name);
      else if (cached === undefined) {
        this.isShipType(shipCandidate.id).then((ok) => {
          if (ok) applyShip(shipCandidate.name);
        });
      }
    }
    if (extra) ev.extra = Math.max(ev.extra, extra);
    for (const r of bestHits) ev.names.set(r.name.toLowerCase(), { name: r.name, id: r.id });

    for (const r of bestHits) {
      this.debug = this.debug || { applied: 0, charHits: 0, sample: [] };
      this.debug.charHits += 1;
      const key = r.name.toLowerCase();
      const prev = this.pilots.get(key) || {};
      const newSystem = systemId || prev.systemId || null;
      let prevSystemId = prev.prevSystemId || null;
      let prevSystemTs = prev.prevSystemTs || null;
      if (prev.systemId && newSystem && Number(prev.systemId) !== Number(newSystem)) {
        prevSystemId = prev.systemId;
        prevSystemTs = prev.ts || null;
      }
      this.pilots.set(key, {
        id: r.id,
        name: prev.name || r.name,
        systemId: newSystem,
        prevSystemId,
        prevSystemTs,
        ship: prev.ship || null,
        source: "chat",
        channel: msg.channel,
        ts: now,
        zkb: `https://zkillboard.com/character/${r.id}/`,
        zkill: prev.zkill || null,
      });
    }
  }

  // ---------------------------------------------------------------- own position

  async pollOwn() {
    if (Date.now() - this.lastOwnPoll < 12_000) return;
    this.lastOwnPoll = Date.now();
    for (const a of this.auth.list()) {
      const id = a.characterId;
      let onlineInfo = null;
      let onlineError = null;
      try {
        onlineInfo = await this.esi.get(`/characters/${id}/online/`, { auth: id });
      } catch (e) {
        onlineError = e.status === 403 ? "нет scope esi-location.read_online.v1" : e.message;
      }

      // без подтверждённого онлайна персонаж не используется для расчётов
      if (!onlineInfo) {
        this.own.set(id, {
          id,
          name: a.name,
          systemId: null,
          systemName: null,
          online: null,
          error: onlineError,
          updatedAt: Date.now(),
        });
        continue;
      }

      if (onlineInfo.online === false) {
        this.own.set(id, {
          id,
          name: a.name,
          systemId: null,
          systemName: null,
          online: false,
          lastLogin: onlineInfo.last_login || null,
          lastLogout: onlineInfo.last_logout || null,
          updatedAt: Date.now(),
        });
        continue;
      }

      try {
        const loc = await this.esi.get(`/characters/${id}/location/`, { auth: id });
        const sys = this.systems.get(loc.solar_system_id);
        this.own.set(id, {
          id,
          name: a.name,
          systemId: loc.solar_system_id,
          systemName: sys?.name || null,
          online: true,
          updatedAt: Date.now(),
        });
      } catch (e) {
        this.own.set(id, {
          id,
          name: a.name,
          systemId: null,
          systemName: null,
          online: true,
          error: e.message,
          updatedAt: Date.now(),
        });
      }
    }
  }

  /** Мгновенный ответ из кэша; недостающие маршруты догружаются в фоне. */
  jumpsCached(from, to) {
    if (!from || !to) return null;
    if (Number(from) === Number(to)) return 0;
    const key = `${from}:${to}`;
    const hit = this.routeCache.get(key);
    if (hit) {
      // успешный результат живёт 30 минут, ошибка — минуту, чтобы повторить
      const ttl = hit.jumps === null ? 60_000 : 30 * 60_000;
      if (Date.now() - hit.ts < ttl) return hit.jumps;
    }

    if (!this.routePending) this.routePending = new Set();
    if (this.routePending.size >= 12) return null; // не заваливаем ESI пачкой
    if (!this.routePending.has(key)) {
      this.routePending.add(key);
      this.esi
        .get(`/route/${from}/${to}/?datasource=tranquility&flag=shortest`)
        .then((route) => {
          const jumps = Array.isArray(route) ? route.length - 1 : null;
          this.routeCache.set(key, { jumps, ts: Date.now() });
        })
        .catch(() => {
          this.routeCache.set(key, { jumps: null, ts: Date.now() });
        })
        .finally(() => this.routePending.delete(key));
    }
    return null;
  }

  // ---------------------------------------------------------------- zKill

  async processZkill() {
    this.zkillStats.ticks += 1;
    if (this.zkillBusy || Date.now() - this.lastZkillAt < 1100) return;
    const now = Date.now();
    const zkillWindow = Math.min(this.recentMs, 3 * 3600_000);
    const target = [...this.pilots.values()].find(
      (p) =>
        p.id &&
        now - p.ts < zkillWindow &&
        (!p.zkillTs || now - p.zkillTs > 120_000) &&
        !this.zkillQueue.has(p.id)
    );
    if (!target) return;
    target.zkillTs = now;
    this.zkillStats.targets += 1;

    this.zkillBusy = true;
    this.zkillQueue.add(target.id);
    this.lastZkillAt = now;
    try {
      const res = await fetch(`https://zkillboard.com/api/characterID/${target.id}/`, {
        headers: { "User-Agent": "EVE-Flip-Intel/1.0", Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        this.zkillStats.fail += 1;
        return;
      }
      const arr = await res.json();
      if (!Array.isArray(arr) || !arr.length) return;
      const latest = arr
        .filter((k) => k.killmail_time)
        .sort((a, b) => Date.parse(b.killmail_time) - Date.parse(a.killmail_time))[0];
      if (!latest) return;

      let shipTypeId = null;
      let isLoss = false;
      if (Number(latest.victim?.character_id) === Number(target.id)) {
        isLoss = true;
        shipTypeId = latest.victim?.ship_type_id ?? null;
      } else {
        const attacker = (latest.attackers || []).find((a) => Number(a.character_id) === Number(target.id));
        shipTypeId = attacker?.ship_type_id ?? null;
      }

      const pilot = this.pilots.get(target.name.toLowerCase());
      if (!pilot) return;
      let shipName = null;
      if (shipTypeId) {
        this.typeNameCache = this.typeNameCache || new Map();
        if (!this.typeNameCache.has(shipTypeId)) {
          try {
            const t = await this.esi.get(`/universe/types/${shipTypeId}/`);
            this.typeNameCache.set(shipTypeId, t?.name || null);
          } catch {
            this.typeNameCache.set(shipTypeId, null);
          }
        }
        shipName = this.typeNameCache.get(shipTypeId) || null;
      }
      pilot.zkill = {
        ts: Date.now(),
        time: latest.killmail_time,
        systemId: latest.solar_system_id,
        shipTypeId,
        shipName,
        isLoss,
        link: latest.killmail_id ? `https://zkillboard.com/kill/${latest.killmail_id}/` : null,
      };
      this.zkillStats.ok += 1;

      // если чат молчит давно и килл свежий — подтягиваем позицию с киллборда
      const chatFresh = Date.now() - pilot.ts < 10 * 60_000;
      const killFresh = Date.now() - (Date.parse(latest.killmail_time) || 0) < 2 * 3600_000;
      if (!chatFresh && killFresh && latest.solar_system_id) {
        pilot.systemId = latest.solar_system_id;
        pilot.source = "zkill";
        pilot.ts = Math.max(pilot.ts, Date.parse(latest.killmail_time) || pilot.ts);
      }
    } catch (e) {
      this.zkillStats.fail += 1;
      this.zkillStats.error = e.message;
    } finally {
      this.zkillBusy = false;
      this.zkillQueue.delete(target.id);
    }
  }

  /** Принудительный пересчёт дистанций (обычно они фиксируются на момент события). */
  recalcDistances() {
    for (const e of this.events.values()) delete e.jumpsCache;
    this.routeCache.clear();
  }

  prune() {    const now = Date.now();
    const maxAge = Math.max(MAX_MESSAGE_AGE, this.recentMs);
    for (const [key, e] of this.events) {
      if (now - e.ts > maxAge) this.events.delete(key);
    }
    for (const [key, p] of this.pilots) {
      if (now - p.ts > maxAge && !(p.zkill && now - p.zkill.ts < maxAge)) {
        this.pilots.delete(key);
      }
    }
    if (this.pilots.size > 800) {
      const sorted = [...this.pilots.entries()].sort((a, b) => b[1].ts - a[1].ts);
      this.pilots = new Map(sorted.slice(0, 800));
    }
  }

  // ---------------------------------------------------------------- channels

  listChannels() {
    const dir = this.chatDir;
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".txt"));
    } catch {
      return [];
    }
    const map = new Map();
    for (const f of files) {
      const info = parseLogName(f);
      if (!info) continue;
      const st = map.get(info.channel) || { name: info.channel, files: 0, lastAt: 0, chars: new Set() };
      st.files += 1;
      st.chars.add(info.charId);
      try {
        const stat = fs.statSync(path.join(dir, f));
        st.lastAt = Math.max(st.lastAt, stat.mtimeMs);
      } catch {}
      map.set(info.channel, st);
    }
    return [...map.values()]
      .map((s) => ({ name: s.name, files: s.files, chars: s.chars.size, lastAt: s.lastAt }))
      .sort((a, b) => b.lastAt - a.lastAt);
  }

  // ---------------------------------------------------------------- state

  /** Регион системы: из кэша, иначе догружается в фоне (эндпоинта «все системы» нет). */
  regionOf(systemId) {
    if (!systemId) return null;
    const hit = this.regions.get(systemId);
    if (hit) return hit;
    if (this.regionPending.has(systemId)) return null;
    this.regionPending.add(systemId);
    (async () => {
      try {
        const sys = await this.esi.get(`/universe/systems/${systemId}/`);
        let regionId = null;
        if (sys?.constellation_id) {
          const cons = await this.esi.get(`/universe/constellations/${sys.constellation_id}/`);
          regionId = cons?.region_id ?? null;
        }
        let regionName = null;
        if (regionId) {
          const region = await this.esi.get(`/universe/regions/${regionId}/`);
          regionName = region?.name || null;
        }
        this.regions.set(systemId, { regionId, regionName });
      } catch {
        this.regions.set(systemId, { regionId: null, regionName: null });
      } finally {
        this.regionPending.delete(systemId);
      }
    })();
    return null;
  }

  async snapshot() {
    const own = [...this.own.values()];
    const rows = [];
    const now = Date.now();
    const events = [...this.events.values()].sort((a, b) => b.ts - a.ts).slice(0, 200);
    let routeBudget = 30;

    for (const e of events) {
      if (!e.names.size) continue;
      const names = [...e.names.values()].map((n) => ({
        name: n.name,
        id: n.id,
        zkb: `https://zkillboard.com/character/${n.id}/`,
      }));

      let ship = e.ship; // только то, что явно написали в чате
      let zkillTime = null;
      let zkillLink = null;
      for (const n of names) {
        const p = this.pilots.get(n.name.toLowerCase());
        if (!zkillTime && p?.zkill?.time) {
          zkillTime = p.zkill.time;
          zkillLink = p.zkill.link;
        }
      }

      let best = e.jumpsCache || null;
      if (!best) {
        for (const o of own) {
          if (!o.systemId || o.online !== true) continue;
          const key = `${o.systemId}:${e.systemId}`;
          const j =
            routeBudget > 0
              ? (routeBudget -= 1, this.jumpsCached(o.systemId, e.systemId))
              : this.routeCache.get(key)?.jumps ?? null;
          if (j === null) continue;
          if (!best || j < best.jumps) best = { jumps: j, character: o.name, systemId: o.systemId, systemName: o.systemName };
        }
        // фиксируем дистанцию на момент события: смена системы своих персонажей её не меняет
        if (best) e.jumpsCache = best;
      }

      const sys = e.systemId ? this.systems.get(e.systemId) : null;
      const region = this.regionOf(e.systemId);

      // направление: сравниваем предыдущую систему пилота с текущей
      let trend = null;
      for (const n of names) {
        const p = this.pilots.get(n.name.toLowerCase());
        if (!p?.prevSystemId || !p.systemId || Number(p.prevSystemId) === Number(p.systemId)) continue;
        if (Date.now() - (p.prevSystemTs || 0) > 30 * 60_000) continue;
        let jNew = null;
        let jPrev = null;
        for (const o of own) {
          if (!o.systemId || o.online !== true) continue;
          const a = this.routeCache.get(`${o.systemId}:${p.systemId}`)?.jumps ?? null;
          const b = this.routeCache.get(`${o.systemId}:${p.prevSystemId}`)?.jumps ?? null;
          if (a !== null && (jNew === null || a < jNew)) jNew = a;
          if (b !== null && (jPrev === null || b < jPrev)) jPrev = b;
        }
        if (jNew !== null && jPrev !== null && jNew !== jPrev) {
          trend = jNew < jPrev ? "toward" : "away";
          break;
        }
      }

      rows.push({
        key: e.key,
        names,
        extra: e.extra || 0,
        ship: ship || null,
        systemId: e.systemId,
        systemName: sys?.name || null,
        regionId: region?.regionId ?? null,
        regionName: region?.regionName || null,
        channel: e.channel,
        ts: e.ts,
        ageSec: Math.round((now - e.ts) / 1000),
        jumps: best?.jumps ?? null,
        nearest: best?.character || null,
        trend,
        zkill: zkillLink,
        zkillTime,
        cleared: Boolean(e.clearedAt),
      });
    }

    rows.sort((a, b) => (a.jumps ?? 999) - (b.jumps ?? 999) || b.ts - a.ts);

    // ZKB рядом: только подтверждённые потери за последние 30 минут
    const zkbRows = [];
    const seenKills = new Set();
    let zkbBudget = 20;
    const nowMs = Date.now();
    for (const p of this.pilots.values()) {
      const z = p.zkill;
      if (!z?.link || !z.systemId || seenKills.has(z.link)) continue;
      if (!z.isLoss) continue;
      const killedAt = Date.parse(z.time || "");
      if (!Number.isFinite(killedAt) || nowMs - killedAt > 30 * 60_000) continue;
      let best = null;
      for (const o of own) {
        if (!o.systemId || o.online !== true) continue;
        const key = `${o.systemId}:${z.systemId}`;
        const j =
          zkbBudget > 0
            ? (zkbBudget -= 1, this.jumpsCached(o.systemId, z.systemId))
            : this.routeCache.get(key)?.jumps ?? null;
        if (j === null) continue;
        if (!best || j < best.jumps) best = { jumps: j, character: o.name };
      }
      if (!best || best.jumps > this.threshold) continue;
      seenKills.add(z.link);
      const zsys = this.systems.get(z.systemId);
      const zregion = this.regionOf(z.systemId);
      zkbRows.push({
        key: z.link,
        name: p.name,
        id: p.id,
        zkb: p.zkb,
        ship: z.shipName || null,
        isLoss: Boolean(z.isLoss),
        systemId: z.systemId,
        systemName: zsys?.name || null,
        regionId: zregion?.regionId ?? null,
        regionName: zregion?.regionName || null,
        jumps: best.jumps,
        nearest: best.character,
        time: z.time,
        ageSec: Math.round((nowMs - (Date.parse(z.time) || nowMs)) / 1000),
      });
    }
    zkbRows.sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0));

    return {
      ready: this.ready,
      chatDir: this.chatDir,
      threshold: this.threshold,
      config: {
        channels: this.cfg.channels || [],
        threshold: this.threshold,
        sound: this.cfg.sound !== false,
        hasSound: Boolean(this.soundFile),
      },
      own,
      warnings: own.filter((o) => o.error).map((o) => `${o.name}: ${o.error} — войдите заново, чтобы проверять онлайн`),
      pilots: rows,
      alerts: rows.filter((r) => !r.cleared && r.jumps !== null && r.jumps <= this.threshold),
      zkb: zkbRows,
      channels: this.listChannels(),
      stats: {
        messages: this.messageCount,
        pilots: this.pilots.size,
        events: this.events.size,
        lastMessageAt: this.lastMessageAt,
        pending: this.pending.length,
        pendingNames: this.nameQueued.size,
        resolved: this.resolveCache.size,
        resolveError: this.lastResolveError || null,
        routes: this.routeCache.size,
        zkill: { ...this.zkillStats, windowSec: 30 * 60 },
      },
      thresholdValue: this.threshold,
    };
  }
}
