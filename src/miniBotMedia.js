'use strict';

// Zero-dependency media helpers for June Mini Web:
//  - `.play` (YouTube search + June-X Ultra sequential audio fallback chain:
//    Junex -> ApiSupreme -> CypherX, using Node 20 built-in fetch)
//  - `.getpp` (profile picture lookup with @lid resolution & binary download)

const APISSUPREME_BASE = 'https://apissupreme.vercel.app/media';
const APISSUPREME_DEFAULT_KEY = 'supreme';
const JUNEX_DEFAULT_BASE = 'https://apisite.junex.space';
const JUNEX_DEFAULT_KEY = 'live_t1prDZ'; // in-file default (Supreme), env overrides
const CYPHERX_DEFAULT_BASE = 'https://media.cypherx.site';

const MAX_AUDIO_BYTES = 48 * 1024 * 1024;
const AUDIO_CACHE_TTL_MS = 5 * 60 * 1000;
const AUDIO_CACHE_MAX = 32;
const resolvedAudioCache = new Map(); // videoId -> { download, title, source, at }

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function isHttpUrl(v) {
    return typeof v === 'string' && /^https?:\/\/[^\s]+$/i.test(v.trim());
}

function extractYouTubeId(input) {
    if (!input) return null;
    const s = String(input).trim();
    if (/^[\w-]{11}$/.test(s)) return s;
    const m = s.match(
        /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|music\.youtube\.com\/watch\?(?:.*&)?v=)([\w-]{11})/
    );
    return m ? m[1] : null;
}

function safePlayTitle(title) {
    return (
        String(title || 'Unknown Title')
            .replace(/[^\w\s\-()]/g, '')
            .trim()
            .slice(0, 100) || 'audio'
    );
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 20000, fetchImpl = globalThis.fetch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer.unref) timer.unref();
    try {
        return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchJson(url, { headers = {}, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
    const res = await fetchWithTimeout(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
    }, timeoutMs, fetchImpl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
}

async function fetchBinary(url, { maxBytes = MAX_AUDIO_BYTES, timeoutMs = 45000, rejectHtml = true, fetchImpl = globalThis.fetch } = {}) {
    const res = await fetchWithTimeout(url, {
        headers: { 'User-Agent': UA, Accept: '*/*' },
        redirect: 'follow',
    }, timeoutMs, fetchImpl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (rejectHtml && /^(text\/html|application\/json)/.test(ct)) {
        throw new Error(`non-media response (${ct})`);
    }
    const lenHeader = Number(res.headers?.get?.('content-length') || 0);
    if (lenHeader > maxBytes) throw new Error('file exceeds size limit');
    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);
    if (!buf.length) throw new Error('empty file');
    if (buf.length > maxBytes) throw new Error('file exceeds size limit');
    return buf;
}

/**
 * Search YouTube for a song query using built-in fetch (no external npm package needed).
 * Parses ytInitialData JSON from YouTube search HTML, with Piped API fallback.
 */
async function searchYouTubeFirst(query, { fetchImpl = globalThis.fetch } = {}) {
    const q = String(query || '').trim();
    if (!q) return null;

    // Primary: YouTube web search HTML -> ytInitialData videoRenderer
    try {
        const res = await fetchWithTimeout(
            `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=EgIQAQ%253D%253D`,
            {
                headers: {
                    'User-Agent': UA,
                    'Accept-Language': 'en-US,en;q=0.9',
                },
            },
            12000,
            fetchImpl
        );
        if (res.ok) {
            const html = await res.text();
            // Extract first videoRenderer { videoId, title }
            const rx = /"videoRenderer"\s*:\s*\{\s*"videoId"\s*:\s*"([\w-]{11})"[\s\S]{0,1600}?"title"\s*:\s*\{\s*"runs"\s*:\s*\[\s*\{\s*"text"\s*:\s*"((?:\\.|[^"\\])+)"/;
            const m = html.match(rx);
            if (m && m[1]) {
                let title = m[2];
                try { title = JSON.parse(`"${title}"`); } catch (_) {}
                return {
                    videoId: m[1],
                    url: `https://www.youtube.com/watch?v=${m[1]}`,
                    title: String(title || '').trim(),
                };
            }
            const idFallback = html.match(/"videoId"\s*:\s*"([\w-]{11})"/);
            if (idFallback && idFallback[1]) {
                return {
                    videoId: idFallback[1],
                    url: `https://www.youtube.com/watch?v=${idFallback[1]}`,
                    title: q,
                };
            }
        }
    } catch (_) {}

    // Fallback: Piped public search API
    const pipedHosts = ['https://pipedapi.kavin.rocks', 'https://api.piped.private.coffee'];
    for (const host of pipedHosts) {
        try {
            const data = await fetchJson(
                `${host}/search?q=${encodeURIComponent(q)}&filter=videos`,
                { timeoutMs: 8000, fetchImpl }
            );
            const items = Array.isArray(data?.items) ? data.items : [];
            for (const it of items) {
                const rawUrl = String(it?.url || '');
                const id = extractYouTubeId(rawUrl.startsWith('http') ? rawUrl : `https://www.youtube.com${rawUrl}`);
                if (id) {
                    return {
                        videoId: id,
                        url: `https://www.youtube.com/watch?v=${id}`,
                        title: String(it.title || q).trim(),
                    };
                }
            }
        } catch (_) {}
    }

    return null;
}

function getCachedAudio(videoId) {
    const entry = resolvedAudioCache.get(videoId);
    if (!entry) return null;
    if (Date.now() - entry.at > AUDIO_CACHE_TTL_MS) {
        resolvedAudioCache.delete(videoId);
        return null;
    }
    return entry;
}

function setCachedAudio(videoId, data) {
    if (resolvedAudioCache.size >= AUDIO_CACHE_MAX) {
        const first = resolvedAudioCache.keys().next().value;
        if (first) resolvedAudioCache.delete(first);
    }
    resolvedAudioCache.set(videoId, { ...data, at: Date.now() });
}

function extractDownloadUrl(data) {
    if (!data || typeof data !== 'object') return { url: null, title: null };
    const d = data.result || data.data || data;
    const url = d.downloadUrl || d.download_url || d.download || d.url || data.downloadUrl || data.download_url || data.download || null;
    const title = d.title || data.title || null;
    return {
        url: isHttpUrl(url) ? String(url).trim() : null,
        title: typeof title === 'string' && title.trim() ? title.trim() : null,
    };
}

/**
 * June-X Ultra sequential audio download chain:
 *   1. Junex API (in-file default key, JUNEX_API_KEY env overrides)
 *   2. ApiSupreme (/media/ytmp3)
 *   3. CypherX (/download?type=audio)
 */
async function resolvePlayAudio(searchQuery, { fetchImpl = globalThis.fetch } = {}) {
    let videoId = null;
    let videoUrl = null;
    let title = null;

    if (/^https?:\/\//i.test(searchQuery)) {
        videoId = extractYouTubeId(searchQuery);
        if (!videoId) {
            const err = new Error('invalid YouTube URL');
            err.userText = '❌ Please provide a valid YouTube video URL or a song name.';
            throw err;
        }
        videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
    } else {
        const found = await searchYouTubeFirst(searchQuery, { fetchImpl });
        if (!found) {
            const err = new Error('no songs found');
            err.userText = '❌ No songs found for that search.';
            throw err;
        }
        videoId = found.videoId;
        videoUrl = found.url;
        title = found.title || null;
    }

    // Check 5-minute resolved URL cache first
    const cached = getCachedAudio(videoId);
    if (cached) {
        try {
            const buffer = await fetchBinary(cached.download, { timeoutMs: 30000, fetchImpl });
            return { buffer, title: title || cached.title || 'Unknown Title', videoUrl, source: cached.source };
        } catch (_) {
            resolvedAudioCache.delete(videoId);
        }
    }

    const errors = [];

    // Leg 1: Junex (if configured)
    const junexKey = String(process.env.JUNEX_API_KEY || process.env.JUNEX_APIS_KEY || JUNEX_DEFAULT_KEY).trim(); // in-file default (Supreme), env overrides
    if (junexKey) {
        try {
            const base = isHttpUrl(process.env.JUNEX_API_BASE)
                ? String(process.env.JUNEX_API_BASE).trim().replace(/\/+$/, '')
                : JUNEX_DEFAULT_BASE;
            const data = await fetchJson(
                `${base}/download/mp3?url=${encodeURIComponent(videoUrl)}`,
                { headers: { Authorization: `Bearer ${junexKey}` }, timeoutMs: 20000, fetchImpl }
            );
            const parsed = extractDownloadUrl(data);
            if (!parsed.url) throw new Error('no downloadUrl');
            const buffer = await fetchBinary(parsed.url, { timeoutMs: 45000, fetchImpl });
            setCachedAudio(videoId, { download: parsed.url, title: parsed.title, source: 'junex' });
            return { buffer, title: title || parsed.title || 'Unknown Title', videoUrl, source: 'junex' };
        } catch (err) {
            errors.push(`junex: ${err.message}`);
        }
    }

    // Leg 2: ApiSupreme
    try {
        const apiKey = String(process.env.APISSUPREME_API_KEY || APISSUPREME_DEFAULT_KEY).trim();
        const data = await fetchJson(
            `${APISSUPREME_BASE}/ytmp3?apikey=${encodeURIComponent(apiKey)}&url=${encodeURIComponent(videoUrl)}`,
            { timeoutMs: 15000, fetchImpl }
        );
        const parsed = extractDownloadUrl(data);
        if (!parsed.url) throw new Error('no downloadUrl');
        const buffer = await fetchBinary(parsed.url, { timeoutMs: 45000, fetchImpl });
        setCachedAudio(videoId, { download: parsed.url, title: parsed.title, source: 'apissupreme' });
        return { buffer, title: title || parsed.title || 'Unknown Title', videoUrl, source: 'apissupreme' };
    } catch (err) {
        errors.push(`apissupreme: ${err.message}`);
    }

    // Leg 3: CypherX
    try {
        const base = isHttpUrl(process.env.CYPHERX_API_BASE)
            ? String(process.env.CYPHERX_API_BASE).trim().replace(/\/+$/, '')
            : CYPHERX_DEFAULT_BASE;
        const data = await fetchJson(
            `${base}/download?url=${encodeURIComponent(videoUrl)}&type=audio`,
            { timeoutMs: 35000, fetchImpl }
        );
        const parsed = extractDownloadUrl(data);
        if (!parsed.url) throw new Error('no download_url');
        const buffer = await fetchBinary(parsed.url, { timeoutMs: 45000, fetchImpl });
        setCachedAudio(videoId, { download: parsed.url, title: parsed.title, source: 'cypherx' });
        return { buffer, title: title || parsed.title || 'Unknown Title', videoUrl, source: 'cypherx' };
    } catch (err) {
        errors.push(`cypherx: ${err.message}`);
    }

    throw new Error(`All audio providers failed (${errors.join('; ')})`);
}

/**
 * Fetch profile picture URL & binary buffer, trying @lid -> phone resolution
 * and falling back from high-res 'image' to 'preview'.
 */
async function fetchProfilePicture(sock, targetJid, { groupMeta = null, jidMap = null, fetchImpl = globalThis.fetch } = {}) {
    const candidates = [];
    const pushUnique = (j) => {
        if (!j || typeof j !== 'string') return;
        const clean = j.replace(/:\d+(?=@)/, '');
        if (!candidates.includes(clean)) candidates.push(clean);
    };

    pushUnique(targetJid);

    if (jidMap?.related) {
        for (const rel of jidMap.related(targetJid) || []) pushUnique(rel);
    }

    if (groupMeta && Array.isArray(groupMeta.participants)) {
        const targetClean = String(targetJid || '').replace(/:\d+(?=@)/, '');
        const p = groupMeta.participants.find((x) => {
            const ids = [x.id, x.jid, x.lid, x.phoneNumber].filter(Boolean).map((v) => String(v).replace(/:\d+(?=@)/, ''));
            return ids.includes(targetClean);
        });
        if (p) {
            pushUnique(p.phoneNumber ? `${String(p.phoneNumber).replace(/\D/g, '')}@s.whatsapp.net` : '');
            pushUnique(p.jid);
            pushUnique(p.id);
            pushUnique(p.lid);
        }
    }

    // Try phone JIDs first if available (WhatsApp profilePictureUrl is most reliable on @s.whatsapp.net)
    candidates.sort((a, b) => (a.endsWith('@s.whatsapp.net') ? 0 : 1) - (b.endsWith('@s.whatsapp.net') ? 0 : 1));

    let lastErr = null;
    for (const jid of candidates) {
        for (const type of ['image', 'preview']) {
            try {
                const url = await sock.profilePictureUrl(jid, type);
                if (url && isHttpUrl(url)) {
                    const buffer = await fetchBinary(url, { maxBytes: 15 * 1024 * 1024, timeoutMs: 15000, fetchImpl });
                    return { jid, url, buffer };
                }
            } catch (err) {
                lastErr = err;
            }
        }
    }

    if (lastErr) throw lastErr;
    return null;
}

// ── Light Junex media (Mini): one API call, URL payloads, no RAM download ──
const JUNEX_PATHS = {
    video: '/download/mp4', tiktok: '/api/download/tiktok',
    tiktokAudio: '/api/download/tiktok/audio', instagram: '/api/download/instagram',
    facebook: '/api/download/facebook', twitter: '/api/download/twitter',
};
function junexBaseUrl() {
    return isHttpUrl(process.env.JUNEX_API_BASE)
        ? String(process.env.JUNEX_API_BASE).trim().replace(/\/+$/, '') : JUNEX_DEFAULT_BASE;
}
function absJunex(v) {
    if (isHttpUrl(v)) return String(v).trim();
    if (typeof v === 'string' && v.startsWith('/')) return junexBaseUrl() + v;
    return null;
}
async function junexGet(pathname, params, fetchImpl) {
    const key = String(process.env.JUNEX_API_KEY || process.env.JUNEX_APIS_KEY || JUNEX_DEFAULT_KEY).trim();
    const qs = new URLSearchParams(params).toString();
    return fetchJson(`${junexBaseUrl()}${pathname}?${qs}`, {
        headers: { Authorization: `Bearer ${key}` }, timeoutMs: 45000, fetchImpl,
    });
}
async function resolveJunexMedia(kind, input, { fetchImpl = globalThis.fetch } = {}) {
    const pathName = JUNEX_PATHS[kind];
    if (!pathName) throw new Error('unknown media kind');
    const params = { url: String(input).trim() };
    if (kind === 'instagram') params.quality = '360';
    if (kind === 'tiktok') params.quality = '360';
    const data = await junexGet(pathName, params, fetchImpl);
    const root = data?.result || data?.data || data || {};
    const media = [];
    const push = (url, type) => { const u = absJunex(url); if (u && !media.some((m) => m.url === u)) media.push({ url: u, type: type || (/\.(jpe?g|png|webp)([?#]|$)/i.test(u) ? 'image' : /\.(mp3|m4a)([?#]|$)/i.test(u) ? 'audio' : 'video') }); };
    if (Array.isArray(root.media)) for (const m of root.media.slice(0, 5)) push(m?.downloadUrl || m?.url, m?.type);
    push(root.downloadUrl || root.download_url || root.url || data?.downloadUrl, kind === 'tiktokAudio' ? 'audio' : undefined);
    if (!media.length) throw new Error('Junex returned no media');
    return { media, title: String(root.title || root.caption || '').slice(0, 300), caption: String(root.caption || '').slice(0, 800) };
}
async function resolveLyrics(query, { fetchImpl = globalThis.fetch } = {}) {
    const data = await junexGet('/api/download/lyrics', { q: String(query).trim() }, fetchImpl);
    const root = data?.result || data?.data || data || {};
    const lyrics = String(root.lyrics || root.text || '').trim();
    if (!lyrics) throw new Error('lyrics not found');
    return { title: String(root.title || query), artist: String(root.artist || ''), lyrics: lyrics.slice(0, 3500) };
}

// .video by link OR query: YouTube/other link direct, plain words searched first.
async function resolveVideo(input, { fetchImpl = globalThis.fetch } = {}) {
    const q = String(input || '').trim();
    if (!q) { const e = new Error('empty'); e.userText = '❌ Usage: .video <link or video name>'; throw e; }
    if (/^https?:\/\//i.test(q) || extractYouTubeId(q)) {
        const id = extractYouTubeId(q);
        return resolveJunexMedia('video', id ? `https://www.youtube.com/watch?v=${id}` : q, { fetchImpl });
    }
    const found = await searchYouTubeFirst(q, { fetchImpl });
    if (!found?.url) { const e = new Error('not found'); e.userText = `❌ No video found for: ${q}`; throw e; }
    const r = await resolveJunexMedia('video', found.url, { fetchImpl });
    if (!r.title && found.title) r.title = found.title;
    return r;
}

module.exports = {
    extractYouTubeId,
    safePlayTitle,
    searchYouTubeFirst,
    resolvePlayAudio,
    resolveJunexMedia,
    resolveVideo,
    resolveLyrics,
    fetchProfilePicture,
    fetchBinary,
};
