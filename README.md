# Qenani Image Host (Railway-ready)

- Public upload: `POST /u` (pa API key, rate-limited)
- API-compatible upload: `POST /1/upload?key=API_KEY` (ngjashëm me ImgBB v1)
- **img2url** super i thjeshtë:
  - `GET /img2url` (form)
  - `POST /img2url` → kthen vetëm **Direct URL** (text/plain)
- Viewer: `/view/:id`
- Short link drejt origjinalit: `/i/:id` → redirect te `/images/:id/original`
- Static images: `/images/:id/{original|thumb|medium}`
- Admin: `/admin/list` dhe `DELETE /admin/:id` (me `x-admin-token`)
- SQLite + disk (Volume 1GB në Railway)

## Start
```bash
cp .env.example .env
npm install
npm start
```
