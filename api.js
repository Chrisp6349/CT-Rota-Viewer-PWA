/* =====================================================
   Cardiothoracic Theatre Viewer
   api.js
   -----------------------------------------------------
   Reads the published ODP/anaesthetist rota (plus the
   CICU import and the published surgeon/nursing rota, if
   either exists for the week) straight from Cadence
   (Firestore), via the shared read-only "viewer" account
   in cadence-config.js.

   Cadence stores each week as flat keys
   ("Monday_<theatreId>_odp1", "Saturday_oncall_odp1" etc -
   the same shape the old Google Sheets backend used, per
   Cadence's own rota.js). buildViewerShape() below turns
   that into the {week, days:{...}} structure every other
   file in this app reads from (viewer.js, oncall-now.js,
   myweek.js, week.js, calendar.js, staff.js, insights.js,
   tv.js).
   ===================================================== */

const DAYS = ["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"];

// The Atrium identifies consultants by initials ("PJ"); CADEX_ANAES_INITIALS
// (config.js) maps those to the full name Cadence's own staff list has for
// them. Mirrors rota.js's own resolveCadexAnaesthetist() - no match (not
// set up in Staff yet, or a locum) falls back to the raw initials as-is.
function resolveCadexAnaesthetist(raw) {
    if (!raw) return "";
    const resolved = CADEX_ANAES_INITIALS[raw.trim().toUpperCase()];
    return resolved || raw;
}

// Turns Cadence's flat rota keys + the department's own theatre list
// (CADENCE_THEATRES from config.js: [{id, name}, ...]) into the same
// nested viewer shape the old Google Sheets backend used to publish.
// `cadexDays` is the week's optional CADEX import ({monday: {"CICU": "VR"},
// ...}, keyed lowercase) - CICU has no field of its own in Cadence, it's
// purely this read-only import, same as rota.js's own cicuReadout().
// `nursingData` is the week's optional published nursing rota (flat keys,
// same "<Day>_<suffix>" shape as the ODP rota) - surgeons live there, not
// in the ODP rota at all, so this is the only source for them.
function buildViewerShape(week, flatData, theatres, cadexDays, nursingData) {
    const data = flatData || {};
    const nd = nursingData || {};
    const out = { week, days: {} };

    DAYS.forEach(day => {
        const cicu = resolveCadexAnaesthetist((cadexDays && cadexDays[day.toLowerCase()] || {}).CICU);
        const surgeonCardiac = nd[`${day}_oncall_surgeon`] || "";
        const surgeonThoracic = nd[`${day}_oncall_surgeon_thoracic`] || "";

        if (day === "Saturday" || day === "Sunday") {
            out.days[day] = {
                weekend: true,
                cicu,
                onCall: {
                    odp1: data[`${day}_oncall_odp1`] || "",
                    session1: data[`${day}_oncall_session1`] || "",
                    odp2: data[`${day}_oncall_odp2`] || "",
                    session2: data[`${day}_oncall_session2`] || "",
                    anaesthetist: data[`${day}_oncall_anaes`] || "",
                    surgeonCardiac,
                    surgeonThoracic
                },
                waitingList: {
                    odp: data[`${day}_wl_odp`] || "",
                    anaesthetist: data[`${day}_wl_anaes`] || "",
                    surgeon: nd[`${day}_wl_surgeon`] || ""
                }
            };
        } else {
            out.days[day] = {
                cicu,
                theatres: theatres.map(t => ({
                    theatre: t.name,
                    odp1: data[`${day}_${t.id}_odp1`] || "",
                    odp1Note: data[`${day}_${t.id}_odp1_note`] || "",
                    odp2: data[`${day}_${t.id}_odp2`] || "",
                    odp2Note: data[`${day}_${t.id}_odp2_note`] || "",
                    anaesthetist: data[`${day}_${t.id}_anaes`] || "",
                    // Up to 2 surgeons per theatre on Cadence's nursing
                    // rota - the first keeps its original unnumbered key,
                    // "surgeon2" is the newer second slot.
                    surgeon: nd[`${day}_${t.id}_surgeon`] || "",
                    surgeon2: nd[`${day}_${t.id}_surgeon2`] || "",
                    list: data[`${day}_${t.id}_list`] || ""
                })),
                support: {
                    odp1: data[`${day}_support1`] || "",
                    odp2: data[`${day}_support2`] || "",
                    odp3: data[`${day}_support3`] || "",
                    list: data[`${day}_support_list`] || ""
                },
                onCall: {
                    odp: data[`${day}_oncall_odp`] || "",
                    extra: data[`${day}_oncall_extra`] || "",
                    anaesthetist: data[`${day}_oncall_anaes`] || "",
                    // Cadence renamed this field from the old
                    // "<day>_fromhome" to "<day>_oncall_home".
                    fromHome: !!data[`${day}_oncall_home`],
                    surgeonCardiac,
                    surgeonThoracic
                }
            };
        }
    });

    return out;
}

class RotaAPI {

    static normalizeWeek(week) {
        return String(week).substring(0, 10);
    }

    // Short-lived cross-page cache (sessionStorage). Every page here is
    // a separate document, so without this, going Dashboard -> Full
    // Week View -> back (or -> On Call Calendar -> back) re-fetched
    // data that had just loaded seconds earlier. Kept short since this
    // is the live rota, not analytics - a genuine change is still
    // visible within a minute regardless of which page you're on.
    static CACHE_KEY = "rota_api_cache_v1";
    static CACHE_TTL_MS = 60 * 1000;

    static getCached(key) {
        try {
            const store = JSON.parse(sessionStorage.getItem(RotaAPI.CACHE_KEY) || "{}");
            const entry = store[key];
            if (entry && (Date.now() - entry.fetchedAt) < RotaAPI.CACHE_TTL_MS) return entry.data;
        } catch (e) { /* corrupt or inaccessible cache - just refetch */ }
        return null;
    }

    static setCached(key, data) {
        try {
            const store = JSON.parse(sessionStorage.getItem(RotaAPI.CACHE_KEY) || "{}");
            store[key] = { fetchedAt: Date.now(), data };
            sessionStorage.setItem(RotaAPI.CACHE_KEY, JSON.stringify(store));
        } catch (e) { /* storage full or unavailable (e.g. private browsing) - fine to skip */ }
    }

    // Every published week, oldest -> newest. Cadence's week documents
    // are keyed by the week's own Monday ("2026-07-27"), so the doc ID
    // is already the date - no separate "week" field to read.
    static async loadPublishedWeeks() {
        const cached = RotaAPI.getCached("archive");
        if (cached) return cached;

        const weeks = await CadenceFirestore.listCollection(
            `departments/${CADENCE.DEPARTMENT_ID}/weeks`
        );

        const result = weeks
            .filter(w => w.published)
            .map(w => ({ week: RotaAPI.normalizeWeek(w.id) }))
            .sort((a, b) => a.week.localeCompare(b.week));

        RotaAPI.setCached("archive", result);
        return result;
    }

    // The most recently published week (what the dashboard shows by default)
    static async loadRota() {
        const cached = RotaAPI.getCached("viewer");
        if (cached) return cached;

        const weeks = await RotaAPI.loadPublishedWeeks();
        if (!weeks.length) throw new Error("No published weeks yet");

        const rota = await RotaAPI.loadWeek(weeks[weeks.length - 1].week);
        RotaAPI.setCached("viewer", rota);
        return rota;
    }

    // One specific published week
    static async loadWeek(week) {
        const normalized = RotaAPI.normalizeWeek(week);
        const cacheKey = "week:" + normalized;
        const cached = RotaAPI.getCached(cacheKey);
        if (cached) return cached;

        await CadenceData.ready; // needed for CADENCE_THEATRES and CADEX_ANAES_INITIALS

        // CICU has no field of its own in Cadence - it only ever exists
        // if this department has The Atrium connected. A department
        // without CADEX set up simply has no cadexImports doc for any
        // week, so this quietly resolves to null and every day's `cicu`
        // comes back empty - the same graceful fallback rota.js uses.
        //
        // Surgeons live in Cadence's nursing rota, a completely separate
        // collection (nursingWeeks) with its own independent `published`
        // flag - a department can publish the ODP rota for a week before
        // (or without ever) publishing that week's nursing rota, so only
        // a published nursing week's data is used, same as everywhere
        // else in this app treats "published" as the line for what ODPs
        // are allowed to see.
        const [doc, cadexDoc, nursingDoc] = await Promise.all([
            CadenceFirestore.getDoc(`departments/${CADENCE.DEPARTMENT_ID}/weeks/${normalized}`),
            CadenceFirestore.getDoc(`departments/${CADENCE.DEPARTMENT_ID}/cadexImports/${normalized}`),
            CadenceFirestore.getDoc(`departments/${CADENCE.DEPARTMENT_ID}/nursingWeeks/${normalized}`)
        ]);
        const nursingData = nursingDoc && nursingDoc.published ? nursingDoc.data : null;
        const rota = buildViewerShape(normalized, doc && doc.data, CADENCE_THEATRES, cadexDoc && cadexDoc.days, nursingData);

        RotaAPI.setCached(cacheKey, rota);
        return rota;
    }
}
