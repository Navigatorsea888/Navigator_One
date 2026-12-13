// Fleet: the GPS / telematics link. An adapter for Wialon (Remote API) that is ready to connect — host and token come
// from the environment, tests put in a fake transport — plus what is done with a position wherever it comes from:
// the latest fix on the vehicle, a thinned history, the odometer, the GPS kilometres of the trip and the
// "standing too long" alert. A track can also be imported from a CSV file.
import { bad, dayOf, n, notFound, r2 } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { activeTripOf, fleetSettings, forgetFleetSettings, parseWhen, pick, readCsv, sayDate, setOdometer, tellFleet, toNumber } from './fleet-core.ts';
import { recalcTrip } from './fleet-trips.ts';

// ---------- Wialon ----------
export interface WialonCall { url: string; svc: string; params: any; sid?: string }
export type WialonTransport = (call: WialonCall) => Promise<any>;
const viaHttp: WialonTransport = async (call) => {
  const body = new URLSearchParams({ svc: call.svc, params: JSON.stringify(call.params) });
  if (call.sid) body.set('sid', call.sid);
  const r = await fetch(call.url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Wialon answered ${r.status}`);
  return r.json();
};
let transport: WialonTransport = viaHttp;
/** Tests (and nothing else) replace the transport; `null` puts the real one back. */
export const setWialonTransport = (fn: WialonTransport | null) => { transport = fn ?? viaHttp; };

/** WIALON_HOST (e.g. https://hst-api.wialon.com) and WIALON_TOKEN, read when needed so a restart is all it takes. */
function wialonConfig(): { url: string; token: string } | null {
  const host = (process.env.WIALON_HOST ?? '').trim().replace(/\/+$/, ''), token = (process.env.WIALON_TOKEN ?? '').trim();
  if (!host || !token) return null;
  return { url: `${/^https?:\/\//i.test(host) ? host : `https://${host}`}/wialon/ajax.html`, token };
}
export function gpsStatus(): { connected: boolean; status: string; host: string | null } {
  const cfg = wialonConfig();
  const missing = [!(process.env.WIALON_HOST ?? '').trim() && 'WIALON_HOST', !(process.env.WIALON_TOKEN ?? '').trim() && 'WIALON_TOKEN'].filter(Boolean);
  return cfg ? { connected: true, status: `Ready to read positions from ${cfg.url.replace(/\/wialon\/ajax\.html$/, '')}`, host: cfg.url.replace(/\/wialon\/ajax\.html$/, '') }
    : { connected: false, status: `Not connected — set ${missing.join(' and ')}`, host: null };
}

const plain = (v: any) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9А-Я]/g, '');
const truthy = (v: any): boolean | null => (v == null || v === '' ? null : typeof v === 'boolean' ? v : Number(v) > 0 || /^(on|true|yes)$/i.test(String(v)));

export interface GpsSync { units: number; matched: number; positions: number; unmatched: string[] }
/** Reads the last message of every Wialon unit and applies it to the vehicle it is mapped to (by unit id, unit name or plate). */
export async function pullWialon(ctx: Ctx): Promise<GpsSync> {
  const cfg = wialonConfig();
  if (!cfg) throw bad(gpsStatus().status);
  const s = await fleetSettings(ctx.db);
  const login = await transport({ url: cfg.url, svc: 'token/login', params: { token: cfg.token } });
  if (!login || login.error || !login.eid) throw bad(`Wialon did not accept the token${login?.error ? ` (error ${Number(login.error)})` : ''}`);
  // flags: 1 base + 1024 last message and position + 8192 counters (mileage)
  const found = await transport({ url: cfg.url, svc: 'core/search_items', sid: login.eid, params: { spec: { itemsType: 'avl_unit', propName: 'sys_name', propValueMask: '*', sortType: 'sys_name' }, force: 1, flags: 9217, from: 0, to: 0 } });
  try { await transport({ url: cfg.url, svc: 'core/logout', sid: login.eid, params: {} }); } catch { /* the session ends by itself */ }
  if (!found || found.error) throw bad(`Wialon refused the request for units${found?.error ? ` (error ${Number(found.error)})` : ''}`);
  const items: any[] = Array.isArray(found.items) ? found.items : [];
  const vehicles = (await ctx.db.query(`SELECT id, reg_no, fleet_gps_unit FROM vehicle WHERE coalesce(active, true)`)).rows;
  const out: GpsSync = { units: items.length, matched: 0, positions: 0, unmatched: [] };
  for (const it of items) {
    const v = vehicles.find((x) => x.fleet_gps_unit && (String(x.fleet_gps_unit).trim() === String(it.id) || plain(x.fleet_gps_unit) === plain(it.nm))) ?? vehicles.find((x) => !x.fleet_gps_unit && plain(x.reg_no) === plain(it.nm));
    if (!v) { if (out.unmatched.length < 20) out.unmatched.push(String(it.nm ?? it.id).slice(0, 60)); continue; }
    out.matched++;
    const pos = it.pos, p = it.lmsg?.p ?? {};
    if (!pos || !Number.isFinite(Number(pos.y)) || !Number.isFinite(Number(pos.x)) || !pos.t) continue;
    await recordFix(ctx, v.id, {
      at: new Date(Number(pos.t) * 1000).toISOString(), lat: Number(pos.y), lon: Number(pos.x), speed: pos.s == null ? null : Number(pos.s),
      ignition: truthy(p[s.gps_ignition_param]), fuel: p[s.gps_fuel_param] == null ? null : Number(p[s.gps_fuel_param]), odometer: it.cnm == null ? null : Number(it.cnm), source: 'Wialon',
    });
    out.positions++;
  }
  const note = `${out.units} unit${out.units === 1 ? '' : 's'} read, ${out.matched} matched to vehicles${out.unmatched.length ? `, not matched: ${out.unmatched.join(', ')}` : ''}`;
  await ctx.db.query(`UPDATE fleet_settings SET gps_last_sync_at = now(), gps_last_sync_note = $1 WHERE id = 1`, [note.slice(0, 500)]);
  forgetFleetSettings();
  return out;
}

// ---------- a position, wherever it came from ----------
export interface Fix { at: string; lat: number; lon: number; speed?: number | null; ignition?: boolean | null; odometer?: number | null; fuel?: number | null; place?: string | null; source: 'Wialon' | 'Track Import' | 'Manual' }
export const mapLink = (lat: any, lon: any): string => `https://www.openstreetmap.org/?mlat=${Number(lat).toFixed(5)}&mlon=${Number(lon).toFixed(5)}#map=13/${Number(lat).toFixed(5)}/${Number(lon).toFixed(5)}`;
const validFix = (f: Fix) => Number.isFinite(f.lat) && Number.isFinite(f.lon) && Math.abs(f.lat) <= 90 && Math.abs(f.lon) <= 180 && !Number.isNaN(Date.parse(f.at));
const insertFix = (ctx: Ctx, vehicleId: number, tripId: number | null, f: Fix) => ctx.db.query(
  `INSERT INTO fleet_position (vehicle_id, trip_id, at, lat, lon, speed, ignition, odometer, fuel_level, place, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
  [vehicleId, tripId, f.at, f.lat, f.lon, f.speed ?? null, f.ignition ?? null, f.odometer ?? null, f.fuel ?? null, f.place ?? null, f.source]);

export async function recordFix(ctx: Ctx, vehicleId: number, fix: Fix, opts: { history?: boolean } = {}): Promise<{ latest: boolean; stored: boolean }> {
  if (!validFix(fix)) throw bad('The position needs a time, a latitude between -90 and 90 and a longitude between -180 and 180');
  const s = await fleetSettings(ctx.db);
  const v = await ctx.db.one(`SELECT id, reg_no, fleet_last_position_at, fleet_stopped_since, fleet_stop_alerted, fleet_gps_odometer_offset FROM vehicle WHERE id = $1`, [vehicleId]);
  if (!v) throw notFound('Vehicle');
  const trip = await activeTripOf(ctx, vehicleId);
  const mine = trip && trip.vehicle_id === vehicleId ? trip : null;
  // history, thinned: one point per so many minutes
  let stored = false;
  if (opts.history !== false) {
    const near = await ctx.db.one(`SELECT 1 AS x FROM fleet_position WHERE vehicle_id = $1 AND at <= $2::timestamptz AND at > $2::timestamptz - ($3 || ' minutes')::interval LIMIT 1`, [vehicleId, fix.at, String(Math.max(0, Math.floor(n(s.gps_history_minutes))))]);
    if (!near) { await insertFix(ctx, vehicleId, trip?.id ?? null, fix); stored = true; }
  }
  const latest = !v.fleet_last_position_at || fix.at >= v.fleet_last_position_at;
  if (!latest) return { latest, stored };
  const moving = n(fix.speed) > 3;
  const stoppedSince: string | null = moving ? null : v.fleet_stopped_since ?? fix.at;
  let alerted = moving ? false : !!v.fleet_stop_alerted;
  const hours = stoppedSince ? (Date.parse(fix.at) - Date.parse(stoppedSince)) / 3_600_000 : 0;
  if (mine && mine.status === 'In Transit' && stoppedSince && !alerted && n(s.gps_stop_alert_hours) > 0 && hours >= n(s.gps_stop_alert_hours)) {
    alerted = true;
    await tellFleet(ctx, {
      title: `Standing for ${Math.floor(hours)} hours: ${v.reg_no} on trip ${mine.number}`,
      body: `${v.reg_no} has not moved since ${sayDate(dayOf(new Date(stoppedSince)))} ${new Date(stoppedSince).toTimeString().slice(0, 5)}. Last position: ${fix.place ?? `${fix.lat.toFixed(5)}, ${fix.lon.toFixed(5)}`} — ${mapLink(fix.lat, fix.lon)}`,
      entity: 'trip_sheet', recordId: mine.id,
    });
  }
  // plain SQL: a position must not make someone's open vehicle form look out of date
  await ctx.db.query(
    `UPDATE vehicle SET fleet_last_position_at = $2, fleet_last_lat = $3, fleet_last_lon = $4, fleet_last_speed = $5, fleet_last_ignition = coalesce($6, fleet_last_ignition), fleet_last_fuel_level = coalesce($7, fleet_last_fuel_level),
            fleet_last_place = $8, fleet_gps_odometer = coalesce($9, fleet_gps_odometer), fleet_stopped_since = $10, fleet_stop_alerted = $11 WHERE id = $1`,
    [vehicleId, fix.at, fix.lat, fix.lon, fix.speed ?? null, fix.ignition ?? null, fix.fuel ?? null, fix.place ?? null, fix.odometer ?? null, stoppedSince, alerted]);
  if (fix.odometer != null && Number.isFinite(fix.odometer)) {
    if (s.gps_updates_odometer) await setOdometer(ctx, vehicleId, n(fix.odometer) + n(v.fleet_gps_odometer_offset), dayOf(new Date(fix.at)));
    if (mine) {
      const start = mine.gps_odo_start == null ? n(fix.odometer) : n(mine.gps_odo_start), km = r2(Math.max(0, n(fix.odometer) - start));
      if (mine.gps_odo_start == null || km !== n(mine.gps_km)) await recalcTrip(ctx, mine.id, { gps_odo_start: start, gps_km: km });
    }
  }
  return { latest, stored };
}

const haversine = (a: Fix, b: Fix): number => {
  const rad = (x: number) => (x * Math.PI) / 180, dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};
export interface TrackImport { points: number; stored: number; km: number; trip: string | null; message: string }
/**
 * A track exported from a tracker or a phone. Columns: Time (or Date and Time), Lat, Lon, and optionally Speed,
 * Odometer, Fuel, Ignition, Place. The length of the track becomes the GPS kilometres of the trip it belongs to
 * (the trip named, else the one the vehicle is on). Importing the same track again replaces it.
 */
export async function importTrack(ctx: Ctx, input: { vehicleId: number; tripId?: number | null; csv: string }): Promise<TrackImport> {
  const v = await ctx.db.one(`SELECT id, reg_no FROM vehicle WHERE id = $1`, [input.vehicleId]);
  if (!v) throw notFound('Vehicle');
  const { headers, rows } = readCsv(input.csv, 5000);
  if (!rows.length) throw bad('The file needs a heading row and at least one position');
  const has = (...names: string[]) => names.some((x) => headers.includes(x));
  if (!has('time', 'datetime', 'date_time', 'timestamp', 'date') || !has('lat', 'latitude') || !has('lon', 'lng', 'long', 'longitude')) throw bad('The file needs the columns Time, Lat and Lon');
  const fixes: Fix[] = [];
  rows.forEach((row, i) => {
    const d = pick(row, 'datetime', 'date_time', 'timestamp', 'date'), t = pick(row, 'time');
    const at = parseWhen(d && t && !/\d:\d\d/.test(d) ? `${d} ${t}` : d || t);
    const lat = toNumber(pick(row, 'lat', 'latitude')), lon = toNumber(pick(row, 'lon', 'lng', 'long', 'longitude'));
    const f: Fix = { at: at ?? '', lat: lat ?? NaN, lon: lon ?? NaN, speed: toNumber(pick(row, 'speed', 'speed_kmh')), odometer: toNumber(pick(row, 'odometer', 'mileage')), fuel: toNumber(pick(row, 'fuel', 'fuel_level')), ignition: truthy(pick(row, 'ignition', 'ign')), place: pick(row, 'place', 'address', 'location').slice(0, 200) || null, source: 'Track Import' };
    if (!at || !validFix(f)) throw bad(`Row ${i + 2}: the time or the position cannot be read`);
    fixes.push(f);
  });
  fixes.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const odo = fixes.map((f) => f.odometer).filter((x): x is number => x != null);
  let km = 0;
  for (let i = 1; i < fixes.length; i++) km += haversine(fixes[i - 1], fixes[i]);
  km = r2(odo.length >= 2 && Math.max(...odo) > Math.min(...odo) ? Math.max(...odo) - Math.min(...odo) : km);

  let trip: any = null;
  if (input.tripId) {
    trip = await ctx.db.one(`SELECT id, number, status, vehicle_id FROM trip_sheet WHERE id = $1`, [input.tripId]);
    if (!trip) throw notFound('Trip');
    if (trip.vehicle_id !== v.id) throw bad(`Trip ${trip.number} is not a trip of ${v.reg_no}`);
    if (trip.status === 'Settled' || trip.status === 'Cancelled') throw bad(`Trip ${trip.number} is ${trip.status}; a track can no longer be added to it`);
  } else {
    const active = await activeTripOf(ctx, v.id);
    if (active && active.vehicle_id === v.id) trip = active;
  }
  const s = await fleetSettings(ctx.db), gap = Math.max(0, n(s.gps_history_minutes)) * 60_000;
  await ctx.db.query(`DELETE FROM fleet_position WHERE vehicle_id = $1 AND source = 'Track Import' AND at >= $2 AND at <= $3`, [v.id, fixes[0].at, fixes[fixes.length - 1].at]);
  let stored = 0, last = -Infinity;
  for (let i = 0; i < fixes.length; i++) {
    const t = Date.parse(fixes[i].at);
    if (i !== fixes.length - 1 && t - last < gap) continue;
    await insertFix(ctx, v.id, trip?.id ?? null, fixes[i]); stored++; last = t;
  }
  // the newest point is the vehicle's position; the odometer of a track is its own counter, so it is not copied
  await recordFix(ctx, v.id, { ...fixes[fixes.length - 1], odometer: null }, { history: false });
  if (trip) await recalcTrip(ctx, trip.id, { gps_km: km });
  return { points: fixes.length, stored, km, trip: trip?.number ?? null, message: `${fixes.length} positions read, ${stored} kept, ${km.toLocaleString('en-US')} km${trip ? `. Trip ${trip.number} now shows ${km.toLocaleString('en-US')} GPS km` : ''}.` };
}

/** Where every own vehicle (and every vehicle that reports) was last seen. */
export async function lastPositions(ctx: Ctx): Promise<any[]> {
  const rows = (await ctx.db.query(
    `SELECT v.id, v.reg_no, coalesce(v.fleet_status, 'Available') AS status, v.fleet_last_position_at AS at, v.fleet_last_lat AS lat, v.fleet_last_lon AS lon, v.fleet_last_speed AS speed, v.fleet_last_ignition AS ignition,
            v.fleet_last_fuel_level AS fuel_level, v.fleet_last_place AS place, v.fleet_odometer AS odometer, v.fleet_stopped_since AS stopped_since, t.id AS trip_id, t.number AS trip, d.name AS driver, t.route
       FROM vehicle v LEFT JOIN trip_sheet t ON t.id = (SELECT max(x.id) FROM trip_sheet x WHERE x.vehicle_id = v.id AND x.status IN ('Dispatched', 'In Transit')) LEFT JOIN driver d ON d.id = t.driver_id
      WHERE coalesce(v.active, true) AND (v.fleet_last_position_at IS NOT NULL OR (coalesce(v.ownership, 'Own') = 'Own' AND coalesce(v.fleet_unit_kind, 'Truck') IN ('Truck', 'Tractor Unit', 'Van')))
      ORDER BY v.fleet_last_position_at DESC NULLS LAST, v.reg_no`)).rows;
  const now = Date.now();
  return rows.map((r) => ({
    ...r, lat: r.lat == null ? null : n(r.lat), lon: r.lon == null ? null : n(r.lon), speed: r.speed == null ? null : n(r.speed),
    map_url: r.lat != null && r.lon != null ? mapLink(r.lat, r.lon) : null,
    age_hours: r.at ? r2((now - Date.parse(r.at)) / 3_600_000) : null,
    stopped_hours: r.stopped_since && r.at ? r2((Date.parse(r.at) - Date.parse(r.stopped_since)) / 3_600_000) : null,
  }));
}
export const sayTime = (iso: any): string => { if (!iso) return ''; const d = new Date(iso); return `${sayDate(dayOf(d))} ${d.toTimeString().slice(0, 5)}`; };
