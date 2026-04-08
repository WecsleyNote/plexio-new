const axios = require('axios');

const PLEX_TV = 'https://plex.tv';
const PLEX_HEADERS = {
  'X-Plex-Client-Identifier': 'plexkeeper',
  'X-Plex-Product': 'PlexioFinal',
  'X-Plex-Version': '2.0.0',
  'X-Plex-Platform': 'Web',
  'X-Plex-Device': 'Stremio',
  'Accept': 'application/json',
};

// ─── AUTH ─────────────────────────────────────────────────────────────────────

async function createPin() {
  const res = await axios.post(`${PLEX_TV}/api/v2/pins`, {}, {
    headers: { ...PLEX_HEADERS },
    params: { strong: true },
  });
  return res.data;
}

async function checkPin(pinId) {
  const res = await axios.get(`${PLEX_TV}/api/v2/pins/${pinId}`, {
    headers: PLEX_HEADERS,
  });
  return res.data;
}

async function getServers(token) {
  const res = await axios.get(`${PLEX_TV}/api/v2/resources`, {
    headers: { ...PLEX_HEADERS, 'X-Plex-Token': token },
    params: { includeHttps: 1, includeRelay: 1 },
  });
  return res.data.filter(r => r.provides === 'server');
}

function getBestConnection(server) {
  const conns = server.connections || [];
  const direct = conns.find(c => !c.relay && c.local === false);
  const relay = conns.find(c => c.relay);
  const local = conns.find(c => c.local);
  return (direct || relay || local)?.uri;
}

// ─── BIBLIOTECA ───────────────────────────────────────────────────────────────

async function getLibraries(serverUrl, token) {
  const res = await axios.get(`${serverUrl}/library/sections`, {
    headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
    timeout: 15000,
  });
  return res.data?.MediaContainer?.Directory || [];
}

async function getLibraryItems(serverUrl, token, sectionKey, start = 0, size = 50) {
  const res = await axios.get(`${serverUrl}/library/sections/${sectionKey}/all`, {
    headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
    params: { 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': size },
    timeout: 15000,
  });
  return res.data?.MediaContainer || {};
}

async function getMetadata(serverUrl, token, ratingKey) {
  const res = await axios.get(`${serverUrl}/library/metadata/${ratingKey}`, {
    headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
    params: { includeElements: 'Stream' },
    timeout: 15000,
  });
  return res.data?.MediaContainer?.Metadata?.[0];
}

async function getSeasons(serverUrl, token, ratingKey) {
  const res = await axios.get(`${serverUrl}/library/metadata/${ratingKey}/children`, {
    headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
    timeout: 15000,
  });
  return res.data?.MediaContainer?.Metadata || [];
}

async function getEpisodes(serverUrl, token, seasonKey) {
  const url = seasonKey.startsWith('http') ? seasonKey : `${serverUrl}${seasonKey}`;
  const res = await axios.get(url, {
    headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
    timeout: 15000,
  });
  return res.data?.MediaContainer?.Metadata || [];
}

async function search(serverUrl, token, query) {
  const res = await axios.get(`${serverUrl}/search`, {
    headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
    params: { query, limit: 20 },
    timeout: 15000,
  });
  return res.data?.MediaContainer?.Metadata || [];
}

// ─── TRANSIENT TOKEN (evita corte em 6-7 min) ────────────────────────────────
// Gera um token de delegação com validade de 48h
async function getTransientToken(serverUrl, token) {
  try {
    const res = await axios.get(`${serverUrl}/security/token`, {
      headers: { 'Accept': 'application/json' },
      params: { type: 'delegation', scope: 'all', 'X-Plex-Token': token },
      timeout: 10000,
    });
    return res.data?.MediaContainer?.token || token;
  } catch (e) {
    console.warn('Transient token falhou, usando token original:', e.message);
    return token;
  }
}

// ─── BUSCA POR IMDB ID (método do plexio-Token — o mais confiável) ────────────
//
// O plexio original resolve IMDB → Plex GUID via plex.tv/library/metadata/matches
// que é a mesma API interna que o Plex usa para fazer matching de metadados.
// Isso funciona muito melhor que buscar direto no servidor local.
//
async function findPlexGuidByImdb(imdbId, matchingToken) {
  // matchingToken: token de um servidor que você É DONO (necessário para matching)
  try {
    const res = await axios.get(`${PLEX_TV}/library/metadata/matches`, {
      headers: { ...PLEX_HEADERS, 'X-Plex-Token': matchingToken },
      params: {
        'X-Plex-Token': matchingToken,
        'guid': `imdb://${imdbId}`,
        'manual': 1,
      },
      timeout: 10000,
    });
    const results = res.data?.MediaContainer?.SearchResult || [];
    if (results.length > 0) {
      return results[0].guid; // ex: "plex://movie/5d776b59ad5437001f79c6f8"
    }
    return null;
  } catch (e) {
    console.warn('findPlexGuidByImdb (plex.tv) falhou:', e.message);
    return null;
  }
}

// Busca item na biblioteca pelo Plex GUID
async function findByPlexGuid(serverUrl, token, plexGuid, plexTypeLabel) {
  try {
    const libraries = await getLibraries(serverUrl, token);
    const targetLibs = libraries.filter(l => l.type === plexTypeLabel);

    for (const lib of targetLibs) {
      try {
        const res = await axios.get(`${serverUrl}/library/sections/${lib.key}/all`, {
          headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
          params: { 'guid': plexGuid, 'X-Plex-Container-Size': 5 },
          timeout: 10000,
        });
        const found = res.data?.MediaContainer?.Metadata?.[0];
        if (found) return found;
      } catch (_) {}
    }
    return null;
  } catch (e) {
    console.warn('findByPlexGuid erro:', e.message);
    return null;
  }
}

// Busca item na biblioteca direto pelo IMDB ID (fallback sem plex.tv)
async function findByImdbIdDirect(serverUrl, token, imdbId, plexTypeLabel) {
  try {
    const libraries = await getLibraries(serverUrl, token);
    const targetLibs = libraries.filter(l => l.type === plexTypeLabel);

    for (const lib of targetLibs) {
      // Tenta guid=imdb://
      try {
        const r1 = await axios.get(`${serverUrl}/library/sections/${lib.key}/all`, {
          headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
          params: { 'guid': `imdb://${imdbId}`, 'X-Plex-Container-Size': 5 },
          timeout: 10000,
        });
        const f1 = r1.data?.MediaContainer?.Metadata?.[0];
        if (f1) return f1;
      } catch (_) {}

      // Tenta externalGuid=imdb://
      try {
        const r2 = await axios.get(`${serverUrl}/library/sections/${lib.key}/all`, {
          headers: { 'X-Plex-Token': token, 'Accept': 'application/json' },
          params: { 'externalGuid': `imdb://${imdbId}`, 'X-Plex-Container-Size': 5 },
          timeout: 10000,
        });
        const f2 = r2.data?.MediaContainer?.Metadata?.[0];
        if (f2) return f2;
      } catch (_) {}
    }
    return null;
  } catch (e) {
    console.warn('findByImdbIdDirect erro:', e.message);
    return null;
  }
}

// ★ Busca principal: tenta plex.tv primeiro, depois fallback direto no servidor
async function findByImdbId(serverUrl, token, imdbId, plexTypeLabel, matchingToken) {
  // 1. Tenta via plex.tv (método do plexio-Token — mais preciso)
  if (matchingToken) {
    try {
      const plexGuid = await findPlexGuidByImdb(imdbId, matchingToken);
      if (plexGuid) {
        const item = await findByPlexGuid(serverUrl, token, plexGuid, plexTypeLabel);
        if (item) {
          console.log(`✅ Encontrado via plex.tv GUID: ${item.title}`);
          return await getMetadata(serverUrl, token, item.ratingKey);
        }
      }
    } catch (_) {}
  }

  // 2. Fallback: busca direta no servidor por IMDB ID
  const item = await findByImdbIdDirect(serverUrl, token, imdbId, plexTypeLabel);
  if (item) {
    console.log(`✅ Encontrado via busca direta: ${item.title}`);
    return await getMetadata(serverUrl, token, item.ratingKey);
  }
  return null;
}

module.exports = {
  createPin,
  checkPin,
  getServers,
  getBestConnection,
  getLibraries,
  getLibraryItems,
  getMetadata,
  getSeasons,
  getEpisodes,
  search,
  getTransientToken,
  findByImdbId,
};
