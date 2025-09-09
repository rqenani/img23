import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mime from 'mime-types';
import sharp from 'sharp';
import Database from 'better-sqlite3';
import { customAlphabet } from 'nanoid';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const {
  API_KEY, ADMIN_TOKEN, PORT=8080, ALLOWED_ORIGINS='*', DISK_DIR='/data',
  RATE_LIMIT_PER_MIN=120, MAX_FILE_MB=32, THUMB_W=260, MEDIUM_W=1280,
  DEFAULT_EXPIRATION_S=0, SITE_NAME='Qenani Images', BASE_URL=''
} = process.env;

if (!API_KEY) { console.error('Missing API_KEY'); process.exit(1); }
if (!ADMIN_TOKEN) { console.error('Missing ADMIN_TOKEN'); process.exit(1); }

const storageRoot = fs.existsSync(DISK_DIR) ? path.join(DISK_DIR, 'storage') : path.join(__dirname, 'storage');
fs.mkdirSync(storageRoot, { recursive: true });
const originalsDir = path.join(storageRoot, 'originals');
const thumbsDir = path.join(storageRoot, 'thumbs');
const mediumDir = path.join(storageRoot, 'medium');
[originalsDir, thumbsDir, mediumDir].forEach(d => fs.mkdirSync(d, { recursive: true }));

const app = express();
app.use(cors({ origin: ALLOWED_ORIGINS === '*' ? true : ALLOWED_ORIGINS.split(',').map(s => s.trim()) }));
app.use(express.json({ limit: '40mb' }));
app.use(express.urlencoded({ extended: true, limit: '40mb' }));
app.use(express.static('public'));

const limiter = rateLimit({ windowMs: 60*1000, max: Number(RATE_LIMIT_PER_MIN)||120 });
app.use('/1/upload', limiter);
const publicLimiter = rateLimit({ windowMs: 60*1000, max: 30 });
app.use('/u', publicLimiter);
app.use('/img2url', publicLimiter);

const dbPath = path.join(storageRoot, 'meta.db');
const db = new Database(dbPath);
db.exec(`CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY, title TEXT, ext TEXT, mime TEXT, size_bytes INTEGER,
  width INTEGER, height INTEGER, created_at INTEGER, expire_at INTEGER,
  delete_token TEXT, original_filename TEXT
);`);

const idNano = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 8);
function nowSec(){ return Math.floor(Date.now()/1000) }
function isImageMime(m){ return typeof m === 'string' && m.startsWith('image/') }
function makeDeleteToken(){ return idNano() + idNano() }
function baseUrlFromReq(req){
  if (BASE_URL) return BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}
const upload = multer({ dest: path.join(storageRoot, 'tmp'), limits: { fileSize: (Number(MAX_FILE_MB)||32)*1024*1024 } });

// Cleanup expirations hourly
setInterval(() => {
  const t = nowSec();
  const rows = db.prepare('SELECT id, ext FROM images WHERE expire_at IS NOT NULL AND expire_at > 0 AND expire_at <= ?').all(t);
  for (const r of rows) {
    try { fs.rmSync(path.join(originalsDir, `${r.id}.${r.ext}`), { force: true });
          fs.rmSync(path.join(thumbsDir, `${r.id}.webp`), { force: true });
          fs.rmSync(path.join(mediumDir, `${r.id}.webp`), { force: true }); } catch {}
    db.prepare('DELETE FROM images WHERE id=?').run(r.id);
  }
}, 60*60*1000);

app.get('/health', (_req,res)=>res.json({ok:true}));

// Public upload (/u)
app.post('/u', upload.single('image'), async (req, res) => {
  try {
    const title = req.body.title || null;
    const expiration = Math.max(0, parseInt(req.body.expiration || DEFAULT_EXPIRATION_S));
    let buf=null, mimeType=null, origFilename=null;

    if (req.file) {
      buf = fs.readFileSync(req.file.path);
      mimeType = req.file.mimetype || mime.lookup(req.file.originalname) || 'application/octet-stream';
      origFilename = req.file.originalname || 'upload';
      fs.unlink(req.file.path, () => {});
    } else if (req.body.url) {
      const r = await fetch(req.body.url, { timeout: 20000 });
      if (!r.ok) throw new Error('Failed to fetch URL');
      const ab = await r.arrayBuffer();
      buf = Buffer.from(ab);
      mimeType = r.headers.get('content-type') || mime.lookup(req.body.url) || 'application/octet-stream';
      origFilename = new URL(req.body.url).pathname.split('/').pop() || 'remote';
    } else if (req.body.image) {
      buf = /^data:/.test(req.body.image) ? Buffer.from(req.body.image.split(',')[1], 'base64') : Buffer.from(req.body.image, 'base64');
      mimeType = 'application/octet-stream';
      origFilename = 'base64';
    } else {
      return res.status(400).json({ success:false, status:400, error:'No image/url/base64 provided' });
    }

    const id = idNano();
    const ext = (mime.extension(mimeType) || 'bin').toLowerCase();
    const createdAt = nowSec();
    const expireAt = expiration > 0 ? createdAt + expiration : null;
    const delTok = makeDeleteToken();

    const origPath = path.join(originalsDir, `${id}.${ext}`);
    fs.writeFileSync(origPath, buf);

    let width=null,height=null;
    const isImg = isImageMime(mimeType);
    if (isImg) {
      try { const meta = await sharp(buf, { animated:false }).metadata();
            width = meta.width || null; height = meta.height || null; } catch {}
      try { await sharp(buf,{animated:false}).resize({width:Number(THUMB_W)||260}).toFormat('webp').toFile(path.join(thumbsDir, `${id}.webp`));
            await sharp(buf,{animated:false}).resize({width:Number(MEDIUM_W)||1280}).toFormat('webp').toFile(path.join(mediumDir, `${id}.webp`)); } catch {}
    }

    db.prepare(`INSERT INTO images (id,title,ext,mime,size_bytes,width,height,created_at,expire_at,delete_token,original_filename)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, title, ext, mimeType, buf.length, width, height, createdAt, expireAt, delTok, origFilename);

    const base = baseUrlFromReq(req);
    const data = {
      id,
      title: title || (origFilename ? (origFilename.split('.').slice(0,-1).join('.') || id) : id),
      url_viewer: `${base}/view/${id}`,
      url: `${base}/images/${id}/original`,
      display_url: isImg ? `${base}/images/${id}/medium` : `${base}/images/${id}/original`,
      width: String(width||0), height: String(height||0), size: String(buf.length),
      time: String(createdAt), expiration: String(expiration||0),
      image: { filename:`original.${ext}`, name:title||id, mime:mimeType, extension:ext, url: `${base}/images/${id}/original` },
      thumb: { filename:`thumb.webp`, name:title||id, mime:'image/webp', extension:'webp', url: `${base}/images/${id}/thumb` },
      medium: { filename:`medium.webp`, name:title||id, mime:'image/webp', extension:'webp', url: `${base}/images/${id}/medium` },
      delete_url: `${base}/d/${id}/${delTok}`
    };
    res.status(200).json({ data, success:true, status:200 });
  } catch (e) {
    console.error(e); res.status(500).json({ success:false, status:500, error:String(e?.message||e) });
  }
});

// img2url (returns direct URL as text/plain)
app.get('/img2url', (req,res)=>res.sendFile(path.join(__dirname,'public','img2url.html')));
app.post('/img2url', upload.single('image'), async (req,res)=>{
  try{
    let buf=null, mimeType=null, origFilename=null;
    if (req.file) {
      buf = fs.readFileSync(req.file.path);
      mimeType = req.file.mimetype || mime.lookup(req.file.originalname) || 'application/octet-stream';
      origFilename = req.file.originalname || 'upload';
      fs.unlink(req.file.path, () => {});
    } else if (req.body.url) {
      const r = await fetch(req.body.url, { timeout: 20000 });
      if (!r.ok) throw new Error('Failed to fetch URL');
      const ab = await r.arrayBuffer();
      buf = Buffer.from(ab);
      mimeType = r.headers.get('content-type') || mime.lookup(req.body.url) || 'application/octet-stream';
      origFilename = new URL(req.body.url).pathname.split('/').pop() || 'remote';
    } else if (req.body.image) {
      buf = /^data:/.test(req.body.image) ? Buffer.from(req.body.image.split(',')[1], 'base64') : Buffer.from(req.body.image, 'base64');
      mimeType = 'application/octet-stream'; origFilename = 'base64';
    } else { return res.status(400).type('text/plain').send('No image/url provided'); }

    const id = idNano();
    const ext = (mime.extension(mimeType) || 'bin').toLowerCase();
    const createdAt = nowSec();
    const delTok = makeDeleteToken();
    fs.writeFileSync(path.join(originalsDir, `${id}.${ext}`), buf);

    // try to make derivatives (non-blocking)
    if (isImageMime(mimeType)) {
      try { await sharp(buf,{animated:false}).resize({width:Number(THUMB_W)||260}).toFormat('webp').toFile(path.join(thumbsDir, `${id}.webp`)); } catch {}
      try { await sharp(buf,{animated:false}).resize({width:Number(MEDIUM_W)||1280}).toFormat('webp').toFile(path.join(mediumDir, `${id}.webp`)); } catch {}
    }

    db.prepare(`INSERT INTO images (id,title,ext,mime,size_bytes,width,height,created_at,expire_at,delete_token,original_filename)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, null, ext, mimeType, buf.length, null, null, createdAt, null, delTok, origFilename);

    const base = baseUrlFromReq(req);
    const direct = `${base}/images/${id}/original`;
    res.status(200).type('text/plain').send(direct);
  }catch(e){ res.status(500).type('text/plain').send('Error: '+String(e?.message||e)); }
});

// API-like upload (/1/upload?key=...)
app.post('/1/upload', upload.single('image'), async (req,res)=>{
  try {
    const key = req.query.key || req.headers['x-api-key'];
    if (key !== API_KEY) return res.status(401).json({ success:false, status:401, error:'Invalid key' });
    req.url = '/u'; // reuse handler logic by calling the function is messy; we duplicate above intentionally
    return app._router.handle(req, res, () => {});
  } catch (e) { return res.status(500).json({ success:false, status:500, error:String(e?.message||e) }); }
});

// Short redirect to original
app.get('/i/:id', (req,res)=>{
  const {id} = req.params;
  const row = db.prepare('SELECT id, ext FROM images WHERE id=?').get(id);
  if (!row) return res.status(404).send('Not found');
  const base = baseUrlFromReq(req);
  return res.redirect(302, `${base}/images/${id}/original`);
});

// Serve images
app.get('/images/:id/:size', (req,res)=>{
  const { id, size } = req.params;
  const row = db.prepare('SELECT id, ext, mime FROM images WHERE id=?').get(id);
  if (!row) return res.status(404).send('Not found');
  let p, mim;
  if (size==='original'){ p = path.join(originalsDir, `${id}.${row.ext}`); mim = row.mime || 'application/octet-stream'; }
  else if (size==='thumb'){ p = path.join(thumbsDir, `${id}.webp`); mim = 'image/webp'; }
  else if (size==='medium'){ p = path.join(mediumDir, `${id}.webp`); mim = 'image/webp'; }
  else return res.status(400).send('Invalid size');
  if (!fs.existsSync(p)) return res.status(404).send('Missing file');
  res.setHeader('Content-Type', mim); fs.createReadStream(p).pipe(res);
});

// Viewer
app.get('/view/:id', (req,res)=>{
  const { id } = req.params;
  const row = db.prepare('SELECT * FROM images WHERE id=?').get(id);
  if (!row) return res.status(404).send('Not found');
  const base = baseUrlFromReq(req);
  const tpl = fs.readFileSync(path.join(__dirname,'templates','view.html'),'utf-8');
  const html = tpl.replace(/{{title}}/g,(row.title||row.original_filename||id))
    .replace(/{{site}}/g,SITE_NAME).replace(/{{id}}/g,id)
    .replace(/{{display_url}}/g, `${base}/images/${id}/medium`)
    .replace(/{{url}}/g, `${base}/images/${id}/original`)
    .replace(/{{thumb_url}}/g, `${base}/images/${id}/thumb`)
    .replace(/{{delete_url}}/g, `${base}/d/${id}/${row.delete_token}`)
    .replace(/{{mime}}/g, row.mime||'')
    .replace(/{{size}}/g, String(row.size_bytes||0))
    .replace(/{{time}}/g, String(row.created_at||0))
    .replace(/{{expiration}}/g, String(row.expire_at||0))
    .replace(/{{filename}}/g, `original.${row.ext}`)
    .replace(/{{isImage}}/g, (row.mime&&row.mime.startsWith('image/'))?'1':'');
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.send(html.replace('{% if isImage %}','').replace('{% else %}','').replace('{% endif %}',''));
});

// Delete via token
app.get('/d/:id/:token', (req,res)=>{
  const { id, token } = req.params;
  const row = db.prepare('SELECT * FROM images WHERE id=?').get(id);
  if (!row) return res.status(404).send('Not found');
  if (token !== row.delete_token) return res.status(401).send('Invalid token');
  try {
    fs.rmSync(path.join(originalsDir, `${id}.${row.ext}`), { force:true });
    fs.rmSync(path.join(thumbsDir, `${id}.webp`), { force:true });
    fs.rmSync(path.join(mediumDir, `${id}.webp`), { force:true });
  } catch {}
  db.prepare('DELETE FROM images WHERE id=?').run(id);
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.send('<h1>U fshi me sukses ✔️</h1>');
});

// Admin
app.get('/admin/list', (req,res)=>{
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN) return res.status(401).json({ error:'Unauthorized' });
  const limit = Math.min(parseInt(req.query.limit||'50',10),200);
  const offset = Math.max(parseInt(req.query.offset||'0',10),0);
  const rows = db.prepare('SELECT id,title,mime,size_bytes,created_at,expire_at,original_filename FROM images ORDER BY created_at DESC LIMIT ? OFFSET ?').all(limit, offset);
  res.json({ rows, limit, offset });
});
app.delete('/admin/:id', (req,res)=>{
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN) return res.status(401).json({ error:'Unauthorized' });
  const { id } = req.params;
  const row = db.prepare('SELECT * FROM images WHERE id=?').get(id);
  if (!row) return res.status(404).json({ error:'Not found' });
  try { fs.rmSync(path.join(originalsDir, `${id}.${row.ext}`), { force:true });
        fs.rmSync(path.join(thumbsDir, `${id}.webp`), { force:true });
        fs.rmSync(path.join(mediumDir, `${id}.webp`), { force:true }); } catch {}
  db.prepare('DELETE FROM images WHERE id=?').run(id);
  res.json({ ok:true });
});

app.listen(PORT, ()=>{ console.log(`Qenani Image Host on http://localhost:${PORT}`); });
