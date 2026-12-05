// Screen language of the PC app (renderer/i18n.js does the translating). Kept per PC in
// userData\language.json: { "lang": "auto" | "ko" | "en" }. 'auto' follows the system (Windows or macOS) display language:
// Korean when it is Korean, English otherwise.
//
// The first time there is no file, the choice is written down once: a PC that already had work-all set
// up (its config.json exists) and an internal build start pinned to Korean, so nobody whose Windows
// happens to be in English finds the app changed under them by an update; a new install of the public
// build starts on 'auto'.
'use strict';

const PREFS = ['auto', 'ko', 'en'];

const normPref = (v) => (PREFS.includes(v) ? v : null);

// systemLangs: app.getPreferredSystemLanguages() (or [app.getLocale()]). Unknown → Korean, as before.
function resolve(pref, systemLangs) {
  if (pref === 'ko' || pref === 'en') return pref;
  const first = (systemLangs || []).find((l) => typeof l === 'string' && l) || '';
  if (!first) return 'ko';
  return /^ko([-_]|$)/i.test(first) ? 'ko' : 'en';
}

// stored: the parsed language.json or null when there is none (or it is unreadable).
// -> { pref, lang, write: the object to write when the file has to be made, else null }.
function decide(stored, { hadConfig, internal, systemLangs }) {
  const have = stored && normPref(stored.lang);
  if (have) return { pref: have, lang: resolve(have, systemLangs), write: null };
  const pref = hadConfig || internal ? 'ko' : 'auto';
  return { pref, lang: resolve(pref, systemLangs), write: { lang: pref } };
}

module.exports = { PREFS, normPref, resolve, decide };
