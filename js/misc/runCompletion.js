// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

/**
 * runCompletion:
 *
 * Matching and ordering of suggestions for the run dialog (Alt+F2) when
 * smart completion is enabled. This module works on plain objects only, so
 * it can be unit tested without a running Cinnamon.
 *
 * A suggestion is placed by the first criterion of CRITERIA it matches.
 */

/* Shorter queries only match the start of a word in an application name,
 * otherwise "ls" would suggest "Browser Tools". */
var MIN_SUBSTRING_QUERY = 3;

/* Programs that only launch another program. An application started through
 * one of them has no meaningful executable name to deduplicate on. */
var WRAPPER_EXECUTABLES = ['env', 'sh', 'bash', 'dash', 'zsh', 'flatpak', 'snap', 'pkexec', 'sudo'];

/* Match criteria, best first: commands, then applications by name, keywords
 * and description. */
var CRITERIA = [
    'command',
    'app-name',
    'app-keywords',
    'app-description'
];

/**
 * normalize:
 * @s (string): text to normalize
 *
 * Returns (string): @s lowercased, with accents and other combining marks
 * removed, so that "Café" matches "cafe".
 */
function normalize(s) {
    if (!s)
        return '';
    return s.normalize('NFKD').replace(/\p{Grapheme_Extend}/gu, '').toLowerCase();
}

/**
 * isCommandPosition:
 * @text (string): the run dialog entry text
 *
 * Returns (boolean): whether @text is a lone first word that is not a path,
 * ie. whether applications and commands should be suggested for it.
 */
function isCommandPosition(text) {
    let word = (text || '').replace(/^\s+/, '');
    return word.length > 0 && !/\s/.test(word) && !word.includes('/') && !word.startsWith('~');
}

/**
 * makeAppRecord:
 * @info (object): `name`, `keywords`, `description`, `executable` (base
 * name, ignored when it is one of WRAPPER_EXECUTABLES) and optionally
 * `detail` (shown next to the name, defaults to `executable`)
 * @payload: anything; handed back untouched in the suggestion
 *
 * Returns (object): an application record for buildSuggestions().
 */
function makeAppRecord(info, payload) {
    let words = s => normalize(s).split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 0);
    let executable = info.executable || '';
    if (WRAPPER_EXECUTABLES.includes(executable))
        executable = '';

    return {
        name: info.name || '',
        detail: info.detail || executable,
        executable,
        normName: normalize(info.name),
        nameWords: words(info.name),
        keywordWords: words(info.keywords),
        descriptionWords: words(info.description),
        payload
    };
}

/* Match quality of an application for one criterion: lower is better,
 * -1 means no match. */
function _appQuality(record, criterion, query) {
    switch (criterion) {
        case 'app-name':
            if (record.normName.startsWith(query))
                return 0;
            if (record.nameWords.some(w => w.startsWith(query)))
                return 1;
            if (query.length >= MIN_SUBSTRING_QUERY && record.normName.includes(query))
                return 2;
            return -1;
        case 'app-keywords':
            return record.keywordWords.some(w => w.startsWith(query)) ? 0 : -1;
        case 'app-description':
            return record.descriptionWords.some(w => w.startsWith(query)) ? 0 : -1;
        default:
            return -1;
    }
}

/* Match quality of a command for one criterion. Command names are file
 * names, so they are matched case-sensitively. An exact name needs no
 * criterion of its own: it is the shortest match, so it sorts first. */
function _commandQuality(command, criterion, query) {
    if (criterion === 'command' && command.startsWith(query))
        return 0;
    return -1;
}

/* Best [tier, quality] for a candidate, or null when no criterion matches
 * it. */
function _bestMatch(qualityFunc) {
    for (let tier = 0; tier < CRITERIA.length; tier++) {
        let quality = qualityFunc(CRITERIA[tier]);
        if (quality >= 0)
            return [tier, quality];
    }
    return null;
}

function _compare(a, b) {
    return a.tier - b.tier ||
           a.quality - b.quality ||
           a.name.length - b.name.length ||
           a.name.localeCompare(b.name);
}

/**
 * buildSuggestions:
 * @text (string): the text typed in the run dialog
 * @sources (object): `apps` (records from makeAppRecord()) and `commands`
 * (array of command names found in PATH)
 * @options (object): `limit` (maximum number of suggestions, 0 for no limit)
 *
 * Returns (array): suggestions, best first. Each one has `kind` ('app' or
 * 'command'), `name`, `detail`, `completion` (the entry text for a command,
 * null for an app), `criterion` and `payload` (the app record payload).
 */
function buildSuggestions(text, sources, options) {
    let raw = (text || '').trim();
    if (raw.length === 0)
        return [];

    let query = normalize(raw);
    let results = [];
    let appExecutables = new Set();

    for (let record of sources.apps || []) {
        let match = _bestMatch(criterion => _appQuality(record, criterion, query));
        if (!match)
            continue;

        if (record.executable.length > 0)
            appExecutables.add(record.executable);

        results.push({
            kind: 'app',
            name: record.name,
            detail: record.detail,
            completion: null,
            criterion: CRITERIA[match[0]],
            payload: record.payload,
            tier: match[0],
            quality: match[1]
        });
    }

    for (let command of new Set(sources.commands || [])) {
        if (appExecutables.has(command))
            continue;

        let match = _bestMatch(criterion => _commandQuality(command, criterion, raw));
        if (!match)
            continue;

        results.push({
            kind: 'command',
            name: command,
            detail: '',
            completion: command + ' ',
            criterion: CRITERIA[match[0]],
            payload: null,
            tier: match[0],
            quality: match[1]
        });
    }

    results.sort(_compare);

    let limit = options.limit || 0;
    return limit > 0 ? results.slice(0, limit) : results;
}
