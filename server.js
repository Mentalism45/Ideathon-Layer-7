const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
require('dotenv').config();

const app = express();
const execFileAsync = promisify(execFile);

// Middleware
app.use(cors());
app.use(express.json());

// Import Routes
const authRoutes = require('./routes/auth');

// MongoDB Connection
async function resolveMongoAtlasSrvWindows(hostname) {
  const script = `
param([Parameter(Mandatory=$true)][string]$h)
$ErrorActionPreference = 'Stop'
$srvs = Resolve-DnsName -Type SRV ("_mongodb._tcp." + $h) | Select-Object NameTarget, Port
$txt = (Resolve-DnsName -Type TXT $h | Select-Object -First 1 -ExpandProperty Strings)
[pscustomobject]@{ srvs = $srvs; txt = $txt } | ConvertTo-Json -Compress
`;

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-Command', script, '-h', hostname],
    { windowsHide: true, maxBuffer: 1024 * 1024 }
  );

  return JSON.parse(stdout.trim());
}

function buildStandardMongoUriFromSrv({ username, password, hostname, pathname, searchParams, srvs, txt }) {
  const hosts = (srvs || [])
    .map(s => ({
      target: String(s.NameTarget || s.nameTarget || '').replace(/\.$/, ''),
      port: Number(s.Port || s.port || 27017),
    }))
    .filter(h => h.target);

  if (hosts.length === 0) {
    throw new Error(`No SRV targets found for ${hostname}`);
  }

  const mergedParams = new URLSearchParams();
  if (typeof txt === 'string' && txt.trim()) {
    for (const [k, v] of new URLSearchParams(txt.trim()).entries()) {
      mergedParams.set(k, v);
    }
  }
  for (const [k, v] of searchParams.entries()) {
    mergedParams.set(k, v);
  }

  if (!mergedParams.has('tls') && !mergedParams.has('ssl')) mergedParams.set('tls', 'true');
  if (!mergedParams.has('retryWrites')) mergedParams.set('retryWrites', 'true');
  if (!mergedParams.has('w')) mergedParams.set('w', 'majority');

  const auth =
    username || password ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : '';

  const db = pathname && pathname !== '/' ? pathname.replace(/^\//, '') : '';
  const hostList = hosts.map(h => `${h.target}:${h.port}`).join(',');
  const qs = mergedParams.toString();

  return `mongodb://${auth}${hostList}/${db}${qs ? `?${qs}` : ''}`;
}

async function connectMongo() {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  const connectOptions = {
    serverSelectionTimeoutMS: Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS || 10000),
  };

  if (!mongoUri) {
    console.warn('MongoDB URI missing. Set MONGO_URI (or MONGODB_URI) in your .env.');
    return;
  }

  try {
    await mongoose.connect(mongoUri, connectOptions);
    console.log('MongoDB successfully connected');
    return;
  } catch (err) {
    const isSrvUri = /^mongodb\+srv:\/\//i.test(mongoUri);
    const isSrvLookupError = err && err.syscall === 'querySrv' && err.code === 'ECONNREFUSED';

    if (!isSrvUri || !isSrvLookupError || process.platform !== 'win32') {
      console.error('MongoDB connection error:', err);
      return;
    }

    try {
      console.warn(
        'MongoDB SRV lookup failed in Node; retrying with a standard connection string (Windows DNS fallback).'
      );

      const u = new URL(mongoUri);
      const resolved = await resolveMongoAtlasSrvWindows(u.hostname);
      const standardUri = buildStandardMongoUriFromSrv({
        username: u.username,
        password: u.password,
        hostname: u.hostname,
        pathname: u.pathname,
        searchParams: u.searchParams,
        srvs: resolved.srvs,
        txt: resolved.txt,
      });

      await mongoose.connect(standardUri, connectOptions);
      console.log('MongoDB successfully connected');
    } catch (fallbackErr) {
      console.error('MongoDB connection error:', err);
      console.error('MongoDB fallback connection error:', fallbackErr);
    }
  }
}

connectMongo();

// Use Routes
app.use('/api/auth', authRoutes);

// Serve static frontend from 'public' directory
app.use(express.static('public'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
