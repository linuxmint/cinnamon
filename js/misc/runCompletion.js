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
 * one of them is matched on the program it starts instead (see
 * programFromArgv()). */
var WRAPPER_EXECUTABLES = ['env', 'sh', 'bash', 'dash', 'zsh', 'flatpak', 'snap', 'pkexec', 'sudo'];

/* Wrappers whose first argument is a "run" subcommand. */
var RUNNER_EXECUTABLES = ['flatpak', 'snap'];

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

function _basename(path) {
    return path.replace(/\/+$/, '').split('/').pop();
}

/**
 * programFromArgv:
 * @argv (array): the command line of an application, split into arguments
 *
 * Skips wrappers (WRAPPER_EXECUTABLES and the "run" of flatpak or snap),
 * variable assignments, options and desktop entry field codes. For a
 * flatpak this gives the application id, which is also the command flatpak
 * puts in PATH.
 *
 * Returns (string): the base name of the program the application really
 * starts, or '' when there is none.
 */
function programFromArgv(argv) {
    let words = [];
    for (let arg of argv || [])
        words.push(...String(arg).split(/\s+/));

    let afterRunner = false;
    for (let word of words) {
        if (word.length === 0)
            continue;

        let base = _basename(word);
        if (WRAPPER_EXECUTABLES.includes(base)) {
            afterRunner = RUNNER_EXECUTABLES.includes(base);
            continue;
        }
        if (afterRunner && word === 'run') {
            afterRunner = false;
            continue;
        }
        if (word.startsWith('-') || word.startsWith('%') || word.startsWith('@@') ||
            /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
            continue;

        return base;
    }

    return '';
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
 * @info (object): `name`, `keywords`, `description`, and optionally `argv`
 * (the command line, split), `executable` (base name, used when there is no
 * `argv`; ignored when it is one of WRAPPER_EXECUTABLES), `detail` (shown
 * next to the name, defaults to the program the application starts) and
 * `favoriteRank` (position among the favorite applications, -1 or missing
 * when it is not one)
 * @payload: anything; handed back untouched in the suggestion
 *
 * Returns (object): an application record for buildSuggestions().
 */
function makeAppRecord(info, payload) {
    let words = s => normalize(s).split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 0);
    let executable;
    if (info.argv && info.argv.length > 0)
        executable = programFromArgv(info.argv);
    else
        executable = WRAPPER_EXECUTABLES.includes(info.executable) ? '' : info.executable || '';

    // Commands that start this application: its program, and its name
    // written as a command ("Sound Recorder" -> sound-recorder, soundrecorder).
    let normName = normalize(info.name).trim();
    let commands = new Set([executable, normName.replace(/\s+/g, '-'), normName.replace(/\s+/g, '')]);
    commands.delete('');

    return {
        name: info.name || '',
        detail: info.detail || executable,
        executable,
        commands,
        favoriteRank: Number.isInteger(info.favoriteRank) && info.favoriteRank >= 0 ? info.favoriteRank : -1,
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
    return b.favorite - a.favorite ||
           a.tier - b.tier ||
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
 * and `favoritesFirst` (put the matching favorite applications first)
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
    // Commands that start an application in the results: shown as the app only.
    let appCommands = new Set();

    for (let record of sources.apps || []) {
        let match = _bestMatch(criterion => _appQuality(record, criterion, query));
        if (!match)
            continue;

        for (let command of record.commands)
            appCommands.add(command);

        results.push({
            kind: 'app',
            name: record.name,
            detail: record.detail,
            completion: null,
            criterion: CRITERIA[match[0]],
            payload: record.payload,
            favorite: !!options.favoritesFirst && record.favoriteRank >= 0,
            tier: match[0],
            quality: match[1]
        });
    }

    for (let command of new Set(sources.commands || [])) {
        if (appCommands.has(command))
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
            favorite: false,
            tier: match[0],
            quality: match[1]
        });
    }

    results.sort(_compare);

    let limit = options.limit || 0;
    return limit > 0 ? results.slice(0, limit) : results;
}

/**
 * favoriteSuggestions:
 * @apps (array): records from makeAppRecord()
 *
 * Returns (array): the favorite applications, in favorites order, as
 * suggestions shaped like those of buildSuggestions(), for an empty entry.
 */
function favoriteSuggestions(apps) {
    return (apps || [])
        .filter(record => record.favoriteRank >= 0)
        .sort((a, b) => a.favoriteRank - b.favoriteRank)
        .map(record => ({
            kind: 'app',
            name: record.name,
            detail: record.detail,
            completion: null,
            criterion: 'favorite',
            payload: record.payload
        }));
}
