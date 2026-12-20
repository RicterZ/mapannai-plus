// Move place-level "general notes" (markers.markdown_content) into trip-scoped notes.
// Dry-run by default. Apply: node scripts/migrate-general-notes.cjs --apply --backup <new-file>
// Idempotent: every (marker, trip) copy is recorded in general_note_migrations with the original HTML,
// and the marker field is only cleared once every owning trip holds the content. Orphans are never touched.
const Database = require('better-sqlite3')
const fs = require('node:fs')
const path = require('node:path')

const SEPARATOR = '<hr>'
const hasContent = html => !!html && (/<img\b/i.test(html) || html.replace(/<[^>]*>|&nbsp;/gi, '').trim().length > 0)
const parse = text => { try { const value = JSON.parse(text || '[]'); return Array.isArray(value) ? value : [] } catch { return [] } }

function plan(db) {
    const columns = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name))
    const tripColumns = columns('trips'), dayColumns = columns('trip_days')
    const owners = new Map()
    const own = (markerId, tripId) => { if (typeof markerId !== 'string') return; if (!owners.has(markerId)) owners.set(markerId, new Set()); owners.get(markerId).add(tripId) }
    if (tripColumns.has('marker_ids')) for (const trip of db.prepare('SELECT id, marker_ids FROM trips').all()) parse(trip.marker_ids).forEach(id => own(id, trip.id))
    const dayFields = ['trip_id', 'marker_ids', 'chains', ...(dayColumns.has('route_chains') ? ['route_chains'] : [])]
    for (const day of db.prepare(`SELECT ${dayFields.join(', ')} FROM trip_days`).all()) {
        parse(day.marker_ids).forEach(id => own(id, day.trip_id))
        parse(day.chains).forEach(chain => Array.isArray(chain) && chain.forEach(id => own(id, day.trip_id)))
        parse(day.route_chains).forEach(chain => (chain?.stops || []).forEach(stop => own(stop?.markerId, day.trip_id)))
    }
    for (const note of db.prepare('SELECT trip_id, marker_id FROM trip_marker_notes').all()) own(note.marker_id, note.trip_id)
    const done = new Set(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'general_note_migrations'").get()
        ? db.prepare('SELECT marker_id || char(31) || trip_id AS k FROM general_note_migrations').all().map(row => row.k) : [])
    const tripName = new Map(db.prepare('SELECT id, name FROM trips').all().map(trip => [trip.id, trip.name]))
    const markers = db.prepare('SELECT id, title, markdown_content AS content FROM markers').all().filter(marker => hasContent(marker.content))
    const actions = [], orphans = []
    for (const marker of markers) {
        const trips = [...(owners.get(marker.id) || [])].filter(id => tripName.has(id))
        if (!trips.length) { orphans.push({ markerId: marker.id, title: marker.title, chars: marker.content.length }); continue }
        for (const tripId of trips) {
            if (done.has(marker.id + '\u001f' + tripId)) { actions.push({ marker, tripId, trip: tripName.get(tripId), action: 'recorded' }); continue }
            const note = db.prepare('SELECT content FROM trip_marker_notes WHERE trip_id = ? AND marker_id = ?').get(tripId, marker.id)
            const action = !note || !hasContent(note.content) ? 'move' : note.content.includes(marker.content) ? 'already' : 'merge'
            actions.push({ marker, tripId, trip: tripName.get(tripId), action, existing: note?.content })
        }
    }
    return { markers, actions, orphans }
}

async function main() {
    const args = process.argv.slice(2)
    const apply = args.includes('--apply')
    const backupIndex = args.indexOf('--backup')
    const backup = backupIndex >= 0 ? args[backupIndex + 1] : undefined
    if (apply && !backup) throw new Error('--apply requires --backup <new-file>')
    const source = path.resolve(process.env.SQLITE_PATH || './data/mapannai.db')
    const db = new Database(source, { readonly: !apply, fileMustExist: true })
    try {
        if (apply) {
            const destination = path.resolve(backup)
            fs.closeSync(fs.openSync(destination, 'wx', 0o600)) // never overwrite an existing backup
            await db.backup(destination)
        }
        const result = plan(db)
        if (apply) db.transaction(() => {
            db.exec(`CREATE TABLE IF NOT EXISTS general_note_migrations (
                marker_id TEXT NOT NULL, trip_id TEXT NOT NULL, action TEXT NOT NULL,
                original_content TEXT NOT NULL, migrated_at TEXT NOT NULL, PRIMARY KEY (marker_id, trip_id))`)
            const now = new Date().toISOString()
            const record = db.prepare('INSERT OR IGNORE INTO general_note_migrations VALUES (?, ?, ?, ?, ?)')
            for (const item of result.actions) {
                if (item.action === 'recorded') continue
                if (item.action !== 'already') {
                    const content = item.action === 'move' ? item.marker.content : `${item.existing}${SEPARATOR}${item.marker.content}`
                    db.prepare(`INSERT INTO trip_marker_notes (trip_id, marker_id, title, content, updated_at) VALUES (?, ?, '', ?, ?)
                        ON CONFLICT(trip_id, marker_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`)
                        .run(item.tripId, item.marker.id, content, now)
                }
                record.run(item.marker.id, item.tripId, item.action, item.marker.content, now)
            }
            // Original HTML stays in general_note_migrations, so clearing the shared field loses nothing.
            for (const marker of result.markers) if (result.actions.some(item => item.marker.id === marker.id))
                db.prepare('UPDATE markers SET markdown_content = ? WHERE id = ? AND markdown_content = ?').run('', marker.id, marker.content)
        }).immediate()
        const count = action => result.actions.filter(item => item.action === action).length
        console.log(JSON.stringify({
            mode: apply ? 'apply' : 'dry-run', database: source, backup: apply ? path.resolve(backup) : null,
            markersWithGeneralNotes: result.markers.length, orphans: result.orphans,
            copies: { move: count('move'), merge: count('merge'), alreadyPresent: count('already'), previouslyRecorded: count('recorded') },
            details: result.actions.map(item => ({ markerId: item.marker.id, title: item.marker.title, trip: item.trip, action: item.action })),
        }, null, 1))
    } finally { db.close() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
