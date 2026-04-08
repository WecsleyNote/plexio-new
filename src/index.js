const express = require('express');
const cors = require('cors');
const fs = require('fs');
const plex = require('./plex');

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : `http://localhost:${PORT}`);

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ─── SESSÕES ──────────────────────────────────────────────────────────────────
const SESSIONS_FILE = '/tmp/plexio-sessions.json';

function loadSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      return new Map(Object.entries(JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf-8'))));
    }
  } catch (e) { console.warn('Erro ao carregar sessões:', e.message); }
  return new Map();
}

function saveSessions(map) {
  try { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries(map), null, 2)); }
  catch (e) { console.warn('Erro ao salvar sessões:', e.message); }
}

const sessions = loadSessions();
const pendingPins = new Map();
console.log(`✅ PlexioFinal | BASE_URL: ${BASE_URL} | Sessões: ${sessions.size}`);

// ─── HELPERS ──────────────────────────────────────────────────────────────────

// Detecta resolução corretamente (inclui casos onde Plex reporta errado)
// ─── DETECÇÃO DE RESOLUÇÃO ────────────────────────────────────────────────────
function detectResolution(media, videoStream) {
  const res = String(media.videoResolution || '').toLowerCase();
  const height = parseInt(videoStream?.height || 0);
  const width = parseInt(videoStream?.width || 0);
  if (res === '4k' || res === '2160' || height >= 2160 || width >= 3840) return '4K';
  if (res === '1080' || height >= 1080) return 'FHD';
  if (res === '720' || height >= 720) return 'HD';
  if (res === '480' || height >= 480) return 'SD';
  if (res === '360' || height >= 360) return '360p';
  return res.toUpperCase() || 'SD';
}

// ─── DETECÇÃO DE CODEC DE VÍDEO ───────────────────────────────────────────────
function detectVideoCodec(media, videoStream) {
  const codec = String(videoStream?.codec || media.videoCodec || '').toLowerCase();
  if (codec.includes('hevc') || codec === 'h265') return 'HEVC';
  if (codec.includes('av1')) return 'AV1';
  if (codec.includes('avc') || codec === 'h264') return 'AVC';
  if (codec.includes('vp9')) return 'VP9';
  if (codec.includes('mpeg4')) return 'MPEG4';
  if (codec.includes('mpeg2')) return 'MPEG2';
  if (codec.includes('xvid') || codec.includes('divx')) return codec.toUpperCase();
  return codec.toUpperCase() || 'VIDEO';
}

// ─── DETECÇÃO HDR / DOLBY VISION ─────────────────────────────────────────────
function detectHDR(videoStream, part) {
  if (!videoStream) return '';
  // Dolby Vision — máxima prioridade
  const isDV = videoStream.DOVIPresent === '1' || videoStream.DOVIPresent === true
    || (part.file || '').toLowerCase().includes('dovi')
    || (part.file || '').toLowerCase().includes('.dv.')
    || String(videoStream.colorPrimaries || '').includes('bt2020');

  // HDR10 / HDR10+
  const isHDR10Plus = String(videoStream.colorTrc || '').includes('arib-std-b67')
    || (part.file || '').toLowerCase().includes('hdr10+');
  const isHDR = videoStream.colorTrc === 'smpte2084'
    || String(videoStream.colorSpace || '').includes('bt2020')
    || (part.file || '').toLowerCase().includes('.hdr.');

  if (isDV && isHDR) return '🔥 DV HDR';
  if (isDV) return '🔥 DV';
  if (isHDR10Plus) return '🌟 HDR10+';
  if (isHDR) return '🌟 HDR';
  return '';
}

// ─── DETECÇÃO DE ÁUDIO ────────────────────────────────────────────────────────
function detectAudio(media, part) {
  // Tenta pegar o stream de áudio principal
  const audioStreams = (part.Stream || []).filter(s => s.streamType === 2);
  const mainAudio = audioStreams.find(s => s.selected === '1') || audioStreams[0];

  const codec = String(mainAudio?.codec || media.audioCodec || '').toLowerCase();
  const channels = parseInt(mainAudio?.channels || media.audioChannels || 0);
  const profile = String(mainAudio?.displayTitle || mainAudio?.extendedDisplayTitle || '').toLowerCase();

  // Dolby Atmos (TrueHD Atmos ou EAC3 Atmos)
  const isAtmos = profile.includes('atmos') || (part.file || '').toLowerCase().includes('atmos');

  // Formatos
  if (isAtmos && codec.includes('truehd')) return '🎧 TrueHD Atmos';
  if (isAtmos && (codec.includes('eac3') || codec.includes('ec3'))) return '🎧 DD+ Atmos';
  if (isAtmos) return '🎧 Atmos';
  if (codec.includes('truehd')) return `🎧 TrueHD ${channels > 0 ? channels + '.1' : ''}`.trim();
  if (codec.includes('dtsx') || profile.includes('dts:x')) return '🔊 DTS:X';
  if (codec.includes('dtsma') || profile.includes('dts-hd ma')) return `🔊 DTS-HD MA ${channels === 8 ? '7.1' : channels === 6 ? '5.1' : ''}`.trim();
  if (codec.includes('dts')) return `🔊 DTS ${channels === 6 ? '5.1' : channels === 8 ? '7.1' : ''}`.trim();
  if (codec.includes('eac3') || codec.includes('ec3')) {
    const ch = channels === 8 ? '7.1' : channels === 6 ? '5.1' : channels === 2 ? '2.0' : '';
    return `🔊 DD+ ${ch}`.trim();
  }
  if (codec.includes('ac3')) {
    const ch = channels === 6 ? '5.1' : channels === 2 ? '2.0' : '';
    return `🔊 DD ${ch}`.trim();
  }
  if (codec.includes('aac')) {
    const ch = channels === 2 ? '2.0' : channels > 2 ? `${channels}.1` : '';
    return `🔊 AAC ${ch}`.trim();
  }
  if (codec.includes('flac')) return `🔊 FLAC ${channels === 6 ? '5.1' : channels === 2 ? '2.0' : ''}`.trim();
  if (codec.includes('pcm') || codec.includes('lpcm')) return `🔊 LPCM ${channels === 6 ? '5.1' : channels === 2 ? '2.0' : ''}`.trim();
  if (codec.includes('mp3')) return '🔊 MP3';
  return codec ? `🔊 ${codec.toUpperCase()}` : '';
}

// ─── FORMATO PRISM ────────────────────────────────────────────────────────────
function formatStream(media, part, sessionId, title) {
  const videoStream = (part.Stream || []).find(s => s.streamType === 1);

  const resLabel = detectResolution(media, videoStream);
  const resIcon = resLabel === '4K' ? '🚀' : resLabel === 'FHD' ? '🎬' : resLabel === 'HD' ? '📺' : '📼';

  const vCodec = detectVideoCodec(media, videoStream);
  const hdrTag = detectHDR(videoStream, part);
  const audioTag = detectAudio(media, part);

  const videoLine = [vCodec, hdrTag].filter(Boolean).join(' ');
  const bitrate = media.bitrate ? `📡 ${(media.bitrate / 1000).toFixed(1)} Mbps` : '';
  const sizeGB = part.size ? `💾 ${(part.size / 1073741824).toFixed(2)} GB` : '';
  const fileName = part.file ? part.file.split('/').pop().replace(/\.[^.]+$/, '') : (title || '');

  const lines = [
    fileName && `🎬 ${fileName}`,
    videoLine && `🎞 ${videoLine}`,
    audioTag,
    [sizeGB, bitrate].filter(Boolean).join(' · '),
    '🟡 Plex Direct',
  ].filter(Boolean);

  return {
    name: `${resIcon} ${resLabel}`,
    description: lines.join('\n'),
    bingeGroup: `plexiofinal-${sessionId.slice(-6)}`,
  };
}

// Converte item Plex para formato catálogo Stremio
function plexItemToStremio(item, serverUrl, token) {
  const type = item.type === 'movie' ? 'movie' : 'series';
  const thumb = item.thumb ? `${serverUrl}${item.thumb}?X-Plex-Token=${token}` : null;
  const art = item.art ? `${serverUrl}${item.art}?X-Plex-Token=${token}` : null;
  return {
    id: `plex:${item.ratingKey}`,
    type,
    name: item.title,
    poster: thumb,
    background: art,
    description: item.summary,
    year: item.year,
    runtime: item.duration ? Math.round(item.duration / 60000) : undefined,
    genres: item.Genre?.map(g => g.tag) || [],
    director: item.Director?.map(d => d.tag) || [],
    cast: item.Role?.map(r => r.tag) || [],
    imdbRating: item.rating,
  };
}

// Busca episódio a partir do IMDB ID da série + temporada + episódio
async function findEpisode(serverUrl, token, imdbId, season, episode, matchingToken) {
  const show = await plex.findByImdbId(serverUrl, token, imdbId, 'show', matchingToken);
  if (!show) { console.warn(`Série ${imdbId} não encontrada`); return null; }

  const seasons = await plex.getSeasons(serverUrl, token, show.ratingKey);
  const targetSeason = seasons.find(s => s.index === parseInt(season));
  if (!targetSeason) { console.warn(`T${season} não encontrada em ${show.title}`); return null; }

  const episodes = await plex.getEpisodes(serverUrl, token, targetSeason.key);
  const ep = episodes.find(e => e.index === parseInt(episode));
  if (!ep) console.warn(`E${episode} não encontrado em T${season} de ${show.title}`);
  return ep || null;
}

// Gera lista de streams com Transient Token (sem corte de sessão)
async function buildStreams(serverUrl, token, metadata, sessionId) {
  const streams = [];
  for (const media of (metadata.Media || [])) {
    for (const part of (media.Part || [])) {
      const transientToken = await plex.getTransientToken(serverUrl, token);
      const url = `${serverUrl}${part.key}?X-Plex-Token=${transientToken}&download=0`;
      const { name, description, bingeGroup } = formatStream(media, part, sessionId, metadata.title || '');
      streams.push({
        url,
        name,
        description,
        behaviorHints: { notWebReady: false, bingeGroup },
      });
    }
  }
  return streams;
}

// ─── ROTAS AUTH ───────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.sendFile('index.html', { root: 'public' }));

app.get('/auth-success', (req, res) => {
  res.send('<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Autorizado</title><style>body{background:#0d0d0f;color:#e5a00d;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;}h2{font-size:1.8rem;}</style></head><body><div><h2>✅ Autorizado! Feche esta janela e volte ao PlexioKeeper.</h2></div></body></html>');
});

app.post('/auth/pin', async (req, res) => {
  try {
    const pin = await plex.createPin();
    pendingPins.set(String(pin.id), pin);
    res.json({
      pinId: pin.id,
      code: pin.code,
      authUrl: `https://app.plex.tv/auth#?clientID=plexkeeper&code=${pin.code}&forwardUrl=${encodeURIComponent(BASE_URL + '/auth-success')}&context[device][product]=PlexioFinal`,
    });
  } catch (e) {
    res.status(500).json({ error: 'Falha ao criar PIN: ' + e.message });
  }
});

app.get('/auth/pin/:pinId', async (req, res) => {
  try {
    const pinData = await plex.checkPin(req.params.pinId);
    if (!pinData.authToken) return res.json({ authorized: false });

    const servers = await plex.getServers(pinData.authToken);
    const sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const sessionData = {
      token: pinData.authToken,
      servers: servers.map(s => ({
        name: s.name,
        clientIdentifier: s.clientIdentifier,
        // accessToken do próprio servidor (pode diferir do token principal em servidores compartilhados)
        accessToken: s.accessToken || pinData.authToken,
        // matchingToken: token principal do usuário, usado para resolver IMDB → Plex GUID via plex.tv
        matchingToken: pinData.authToken,
        url: plex.getBestConnection(s),
        owned: s.owned,
      })),
    };

    sessions.set(sessionId, sessionData);
    saveSessions(sessions);
    pendingPins.delete(req.params.pinId);
    res.json({ authorized: true, sessionId, servers: sessionData.servers });
  } catch (e) {
    res.status(500).json({ error: 'Falha ao verificar PIN: ' + e.message });
  }
});

app.get('/configure/:sessionId/:serverIndex/install', (req, res) => {
  const { sessionId, serverIndex } = req.params;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Sessão não encontrada' });
  const server = session.servers[parseInt(serverIndex)];
  if (!server) return res.status(404).json({ error: 'Servidor não encontrado' });
  const manifestUrl = `${BASE_URL}/addon/${sessionId}/${serverIndex}/manifest.json`;
  const stremioUrl = manifestUrl.replace('https://', 'stremio://').replace('http://', 'stremio://');
  res.json({ manifestUrl, stremioUrl });
});

// ─── ADDON ROUTER ─────────────────────────────────────────────────────────────
const addonRouter = express.Router({ mergeParams: true });

addonRouter.get('/manifest.json', (req, res) => {
  const { sessionId, serverIndex } = req.params;
  const session = sessions.get(sessionId);
  if (!session) return res.status(404).json({ error: 'Sessão expirada' });
  const server = session.servers[parseInt(serverIndex)];
  res.json({
    id: `community.plexiofinal.${sessionId.slice(-8)}`,
    version: '2.0.0',
    name: `Plex — ${server?.name || 'Servidor'}`,
    description: 'Addon Plex para Stremio com reconhecimento preciso e sem interrupções.',
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'plex:'],
    catalogs: [
      {
        type: 'movie',
        id: `plex_movies_${sessionId}_${serverIndex}`,
        name: `🎬 Plex — ${server?.name || 'Filmes'}`,
        extra: [{ name: 'search', isRequired: false }],
      },
      {
        type: 'series',
        id: `plex_series_${sessionId}_${serverIndex}`,
        name: `📺 Plex — ${server?.name || 'Séries'}`,
        extra: [{ name: 'search', isRequired: false }],
      },
    ],
    behaviorHints: { configurable: false, configurationRequired: false },
  });
});

// ─── CATÁLOGO ─────────────────────────────────────────────────────────────────
async function handleCatalog(req, res) {
  const { sessionId, serverIndex, type } = req.params;
  const session = sessions.get(sessionId);
  if (!session) return res.json({ metas: [] });
  const server = session.servers[parseInt(serverIndex)];
  if (!server?.url) return res.json({ metas: [] });

  try {
    let searchQuery = null;
    if (req.params.extra) {
      const match = decodeURIComponent(req.params.extra).match(/search=([^&]+)/);
      if (match) searchQuery = decodeURIComponent(match[1]);
    }

    let items = [];
    if (searchQuery) {
      const results = await plex.search(server.url, server.accessToken, searchQuery);
      items = results.filter(r => type === 'movie' ? r.type === 'movie' : r.type === 'show');
    } else {
      const libraries = await plex.getLibraries(server.url, server.accessToken);
      const plexType = type === 'movie' ? 'movie' : 'show';
      for (const lib of libraries.filter(l => l.type === plexType)) {
        const result = await plex.getLibraryItems(server.url, server.accessToken, lib.key, 0, 100);
        items = items.concat(result.Metadata || []);
      }
    }

    res.json({ metas: items.map(item => plexItemToStremio(item, server.url, server.accessToken)) });
  } catch (e) {
    console.error('Catálogo erro:', e.message);
    res.json({ metas: [] });
  }
}

addonRouter.get('/catalog/:type/:catalogId.json', handleCatalog);
addonRouter.get('/catalog/:type/:catalogId/:extra.json', handleCatalog);

// ─── META ─────────────────────────────────────────────────────────────────────
addonRouter.get('/meta/:type/:id.json', async (req, res) => {
  const { sessionId, serverIndex, type, id } = req.params;
  const session = sessions.get(sessionId);
  if (!session) return res.json({ meta: null });
  const server = session.servers[parseInt(serverIndex)];
  if (!server?.url) return res.json({ meta: null });

  try {
    if (id.startsWith('plex:')) {
      const ratingKey = id.replace('plex:', '');
      const metadata = await plex.getMetadata(server.url, server.accessToken, ratingKey);
      if (!metadata) return res.json({ meta: null });

      if (type === 'series') {
        // Monta meta com episódios para séries nativas do Plex
        const seasons = await plex.getSeasons(server.url, server.accessToken, ratingKey);
        const videos = [];
        for (const season of seasons.filter(s => s.type === 'season')) {
          const episodes = await plex.getEpisodes(server.url, server.accessToken, season.key);
          for (const ep of episodes) {
            videos.push({
              id: `plex:${ep.ratingKey}`,
              title: ep.title,
              season: ep.parentIndex,
              episode: ep.index,
              overview: ep.summary,
              thumbnail: ep.thumb ? `${server.url}${ep.thumb}?X-Plex-Token=${server.accessToken}` : undefined,
              released: ep.originallyAvailableAt ? new Date(ep.originallyAvailableAt).toISOString() : undefined,
            });
          }
        }
        return res.json({
          meta: {
            ...plexItemToStremio(metadata, server.url, server.accessToken),
            videos,
          },
        });
      }

      return res.json({ meta: plexItemToStremio(metadata, server.url, server.accessToken) });
    }

    // IMDB ID — deixa Cinemeta fornecer os metadados
    res.json({ meta: null });
  } catch (e) {
    console.error('Meta erro:', e.message);
    res.json({ meta: null });
  }
});

// ─── STREAM ───────────────────────────────────────────────────────────────────
addonRouter.get('/stream/:type/:id.json', async (req, res) => {
  const { sessionId, serverIndex, type, id } = req.params;
  const session = sessions.get(sessionId);
  if (!session) return res.json({ streams: [] });
  const server = session.servers[parseInt(serverIndex)];
  if (!server?.url) return res.json({ streams: [] });

  try {
    let metadata = null;

    if (id.startsWith('plex:')) {
      // ID nativo Plex — busca direta
      metadata = await plex.getMetadata(server.url, server.accessToken, id.replace('plex:', ''));

    } else if (id.startsWith('tt')) {
      // ID do IMDB — usa matchingToken para resolução precisa via plex.tv
      const parts = id.split(':');
      const imdbId = parts[0];

      if (type === 'movie') {
        metadata = await plex.findByImdbId(
          server.url, server.accessToken, imdbId, 'movie', server.matchingToken
        );
      } else if (type === 'series') {
        const season = parts[1];
        const episode = parts[2];
        if (season && episode) {
          metadata = await findEpisode(
            server.url, server.accessToken, imdbId, season, episode, server.matchingToken
          );
        } else {
          return res.json({ streams: [] });
        }
      }
    }

    if (!metadata) {
      console.log(`Nenhum resultado: id=${id} type=${type}`);
      return res.json({ streams: [] });
    }

    const streams = await buildStreams(server.url, server.accessToken, metadata, sessionId);
    console.log(`✅ ${streams.length} stream(s) para ${id}`);
    res.json({ streams });

  } catch (e) {
    console.error('Stream erro:', e.message);
    res.json({ streams: [] });
  }
});

app.use('/addon/:sessionId/:serverIndex', addonRouter);
app.listen(PORT, () => console.log(`✅ PlexioFinal rodando | PORT:${PORT} | BASE_URL:${BASE_URL}`));
