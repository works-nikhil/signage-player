const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const config = require('./config.json');

const app = express();

const ROOT_DIR = __dirname;
const CACHE_DIR = path.join(ROOT_DIR, 'cache');
const ASSETS_DIR = path.join(CACHE_DIR, 'assets');
const PLAYLIST_FILE = path.join(CACHE_DIR, 'playlist.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const SUPPORTED_MIME_PREFIXES = ['image/', 'video/'];

let syncInProgress = false;

function log(...args) {
  console.log(new Date().toISOString(), '-', ...args);
}

async function ensureDirs() {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.mkdir(ASSETS_DIR, { recursive: true });
}

function isSupportedAsset(asset) {
  if (!asset || !asset.mime_type) return false;
  return SUPPORTED_MIME_PREFIXES.some((prefix) =>
    asset.mime_type.startsWith(prefix)
  );
}

function sanitizeFilename(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function getAssetExtension(asset) {
  const objectPath = asset.object_path || '';
  const ext = path.extname(objectPath);
  if (ext) return ext.toLowerCase();

  if (asset.mime_type === 'image/jpeg') return '.jpg';
  if (asset.mime_type === 'image/png') return '.png';
  if (asset.mime_type === 'video/mp4') return '.mp4';

  return '';
}

function getLocalFilename(asset) {
  const ext = getAssetExtension(asset);
  const base = sanitizeFilename(asset.id);
  return `${base}${ext}`;
}

function getLocalFilePath(asset) {
  return path.join(ASSETS_DIR, getLocalFilename(asset));
}

function getPublicAssetPath(asset) {
  return `/assets/${getLocalFilename(asset)}`;
}

async function loadLocalPlaylist() {
  try {
    const raw = await fsp.readFile(PLAYLIST_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveLocalPlaylist(data) {
  const tmpFile = `${PLAYLIST_FILE}.tmp`;
  await fsp.writeFile(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
  await fsp.rename(tmpFile, PLAYLIST_FILE);
}

function normalizePlaylistResponse(apiData) {
  const playlist = apiData?.playlist || null;

  if (!playlist) {
    return {
      ok: true,
      device_id: apiData?.device_id || null,
      last_seen_at: apiData?.last_seen_at || null,
      playlist: null,
      items: []
    };
  }

  const items = (playlist.items || [])
    .filter((item) => item && item.asset)
    .filter((item) => isSupportedAsset(item.asset))
    .sort((a, b) => {
      if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
      return String(a.id).localeCompare(String(b.id));
    })
    .map((item) => ({
      id: item.id,
      sort_order: item.sort_order,
      duration_seconds: item.duration_seconds || 10,
      is_active: !!item.is_active,
      language_code: item.language_code || null,
      starts_at: item.starts_at || null,
      ends_at: item.ends_at || null,
      asset: {
        id: item.asset.id,
        bucket: item.asset.bucket,
        object_path: item.asset.object_path,
        mime_type: item.asset.mime_type,
        bytes: item.asset.bytes,
        signed_url: item.asset.signed_url,
        local_file: getLocalFilename(item.asset),
        local_url: getPublicAssetPath(item.asset)
      }
    }));

  return {
    ok: true,
    device_id: apiData?.device_id || null,
    last_seen_at: apiData?.last_seen_at || null,
    playlist: {
      id: playlist.id,
      name: playlist.name,
      updated_at: playlist.updated_at
    },
    items
  };
}

function buildManifestHash(normalized) {
  const payload = {
    playlist: normalized.playlist,
    items: normalized.items.map((item) => ({
      id: item.id,
      sort_order: item.sort_order,
      duration_seconds: item.duration_seconds,
      asset_id: item.asset.id,
      object_path: item.asset.object_path,
      mime_type: item.asset.mime_type
    }))
  };

  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

async function downloadFile(url, destPath) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Download failed: ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const tempPath = `${destPath}.tmp`;
  await fsp.writeFile(tempPath, buffer);
  await fsp.rename(tempPath, destPath);
}

async function fetchHeartbeat() {
    const body = {
      device_id: config.deviceId
    };
  
    const response = await fetch(config.heartbeatUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });
  
    const text = await response.text();
  
    if (!response.ok) {
      throw new Error(`Heartbeat failed: ${response.status} ${response.statusText} - ${text}`);
    }
  
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Heartbeat returned non-JSON response: ${text}`);
    }
  }

async function removeUnusedAssets(validAssets) {
  const files = await fsp.readdir(ASSETS_DIR);
  const validSet = new Set(validAssets);

  for (const file of files) {
    if (!validSet.has(file)) {
      const fullPath = path.join(ASSETS_DIR, file);
      await fsp.unlink(fullPath).catch(() => {});
      log('Deleted unused asset:', file);
    }
  }
}

async function syncPlaylist() {
  if (syncInProgress) {
    log('Sync skipped: already in progress');
    return;
  }

  syncInProgress = true;

  try {
    log('Calling heartbeat API...');
    const apiData = await fetchHeartbeat();

    if (!apiData.ok) {
      throw new Error('API returned ok=false');
    }

    const normalized = normalizePlaylistResponse(apiData);
    const manifestHash = buildManifestHash(normalized);
    const localPlaylist = await loadLocalPlaylist();

    const oldHash = localPlaylist?.manifest_hash || null;
    const newHash = manifestHash;

    if (oldHash === newHash) {
      log('Playlist unchanged');
      return;
    }

    log('Playlist changed. Syncing assets...');

    const assetFilesToKeep = [];

    for (const item of normalized.items) {
      const asset = item.asset;
      const localPath = getLocalFilePath(asset);
      const localFilename = getLocalFilename(asset);
      assetFilesToKeep.push(localFilename);

      const exists = fs.existsSync(localPath);
      if (!exists) {
        if (!asset.signed_url) {
          log('Skipping asset without signed_url:', asset.object_path);
          continue;
        }
        log('Downloading asset:', asset.object_path);
        await downloadFile(asset.signed_url, localPath);
      }
    }

    await removeUnusedAssets(assetFilesToKeep);

    const finalManifest = {
      ...normalized,
      manifest_hash: newHash,
      synced_at: new Date().toISOString()
    };

    await saveLocalPlaylist(finalManifest);
    log('Playlist synced successfully');
  } catch (error) {
    log('Sync failed:', error.message);
  } finally {
    syncInProgress = false;
  }
}

function getRelativeTime(dateString) {
  if (!dateString) return 'never';
  const diffMs = Date.now() - new Date(dateString).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

app.use(express.static(PUBLIC_DIR));
app.use('/assets', express.static(ASSETS_DIR));

app.get('/playlist.json', async (_req, res) => {
  const playlist = await loadLocalPlaylist();
  res.json(
    playlist || {
      ok: true,
      playlist: null,
      items: [],
      message: 'No cached playlist yet'
    }
  );
});

app.get('/health', async (_req, res) => {
  const playlist = await loadLocalPlaylist();
  res.json({
    ok: true,
    device_id: config.deviceId,
    playlist_id: playlist?.playlist?.id || null,
    playlist_name: playlist?.playlist?.name || null,
    last_synced_at: playlist?.synced_at || null,
    last_synced_relative: getRelativeTime(playlist?.synced_at || null),
    item_count: playlist?.items?.length || 0
  });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

async function start() {
  await ensureDirs();
  await syncPlaylist();

  app.listen(config.serverPort, () => {
    log(`Local player server running on http://localhost:${config.serverPort}`);
  });

  const base = config.pollIntervalMs || 300000;

  setInterval(async () => {
    const jitter = Math.floor(Math.random() * 30000); // up to 30s
    setTimeout(syncPlaylist, jitter);
  }, base);
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});