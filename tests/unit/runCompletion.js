// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

// Test cases for the run dialog smart completion (js/misc/runCompletion.js)

const JsUnit = imports.jsUnit;
const assertEquals = JsUnit.assertEquals;

const RunCompletion = imports.misc.runCompletion;

function app(name, keywords, description, executable, detail, argv) {
    return { name, keywords, description, executable, detail, argv };
}

const APP_INFOS = [
    app('Firefox', 'Internet;WWW;Browser;Web;Explorer', 'Browse the World Wide Web', 'firefox'),
    app('Files', 'folder;manager;explore;disk', 'Access and organize files', 'nemo'),
    app('Terminal', 'shell;prompt;command;commandline', 'Use the command line', 'gnome-terminal'),
    app('LibreOffice Writer', 'Text;Letter;Fax;Document', 'Create and edit text', 'libreoffice'),
    app('Browser Tools', '', '', 'browser-tools'),
    app('Café Manager', '', '', 'cafe-manager'),
    app('Spotify', '', 'Music for everyone', '', 'com.spotify.Client'),
    app('Environment Editor', '', '', 'env'),
    app('Tenacity', '', '', 'env', '', ['env', 'UBUNTU_MENUPROXY=0', 'tenacity', '%F']),
    app('Deluge', '', '', 'deluge-gtk'),
    app('VSCodium', '', '', 'codium'),
    app('Sound Recorder', '', '', 'gnome-sound-recorder'),
];

// App records, with @favorites (app names, in favorites order) marked as favorites
function records(favorites = []) {
    return APP_INFOS.map(info => RunCompletion.makeAppRecord(
        Object.assign({ favoriteRank: favorites.indexOf(info.name) }, info), { id: info.name }));
}

const APPS = records();

const COMMANDS = ['ls', 'lsblk', 'lsof', 'firefox', 'nemo', 'fish', 'fig', 'libreoffice',
                  'less', 'spotify', 'ls', 'env', 'tenacity', 'deluge', 'deluge-gtk',
                  'deluge-console', 'vscodium', 'codium', 'sound-recorder'];

function names(query, options = {}) {
    let limit = options.limit || 0;
    let apps = options.favorites ? records(options.favorites) : APPS;
    let favoritesFirst = !!options.favoritesFirst;
    return RunCompletion.buildSuggestions(query, { apps, commands: COMMANDS },
                                          { limit, favoritesFirst }).map(s => s.name);
}

function assertList(message, expected, actual) {
    assertEquals(message, JSON.stringify(expected), JSON.stringify(actual));
}

// normalize: case and accents
assertEquals('normalize lowercases and strips accents', 'cafe', RunCompletion.normalize('Café'));
assertEquals('normalize of null is empty', '', RunCompletion.normalize(null));

// Criteria ranking
assertList('commands first, then app name, keywords and description',
           ['command', 'app-name', 'app-keywords', 'app-description'],
           RunCompletion.CRITERIA);

// programFromArgv: the program an application really starts
assertEquals('plain program', 'codium', RunCompletion.programFromArgv(['/usr/bin/codium', '%F']));
assertEquals('env with variables', 'tenacity',
             RunCompletion.programFromArgv(['env', 'UBUNTU_MENUPROXY=0', 'tenacity', '%F']));
assertEquals('pkexec', 'lightdm-settings', RunCompletion.programFromArgv(['pkexec', 'lightdm-settings']));
assertEquals('flatpak run gives the app id, the command flatpak exports', 'com.jeffser.Pigment',
             RunCompletion.programFromArgv(['/usr/bin/flatpak', 'run', '--branch=stable', '--arch=x86_64',
                                            '--command=pigment', '--file-forwarding',
                                            'com.jeffser.Pigment', '@@u', '%U', '@@']));
assertEquals('sh -c script', 'foo', RunCompletion.programFromArgv(['sh', '-c', 'foo --bar']));
assertEquals('only a wrapper', '', RunCompletion.programFromArgv(['env']));
assertEquals('no argv', '', RunCompletion.programFromArgv(null));

// isCommandPosition
assertEquals('single word', true, RunCompletion.isCommandPosition('ls'));
assertEquals('leading spaces ignored', true, RunCompletion.isCommandPosition('  ls'));
assertEquals('argument position', false, RunCompletion.isCommandPosition('ls -'));
assertEquals('trailing space means argument', false, RunCompletion.isCommandPosition('ls '));
assertEquals('second word', false, RunCompletion.isCommandPosition('cmd arg'));
assertEquals('absolute path', false, RunCompletion.isCommandPosition('/usr/b'));
assertEquals('relative path', false, RunCompletion.isCommandPosition('bin/x'));
assertEquals('home path', false, RunCompletion.isCommandPosition('~/Do'));
assertEquals('empty text', false, RunCompletion.isCommandPosition(''));

// Ranking
assertList('empty query gives nothing', [], names(''));
assertList('blank query gives nothing', [], names('   '));
assertList('commands by length, so the exact name comes first; duplicates removed',
           ['ls', 'lsof', 'lsblk'], names('ls'));
assertList('app name prefix; command equal to the app executable is dropped',
           ['Firefox'], names('fire'));
assertList('an app is not matched by its executable: its command is shown instead',
           ['nemo'], names('nem'));
assertList('app name prefix beats keyword match',
           ['Browser Tools', 'Firefox'], names('brow'));
assertList('app name word start', ['LibreOffice Writer'], names('writ'));
assertList('name substring for queries of 3+ characters', ['Browser Tools'], names('ools'));
assertList('accent-insensitive app match', ['Café Manager'], names('cafe'));
assertList('app found by description word', ['Files'], names('organize'));
assertList('commands before apps by default', ['fig', 'fish', 'Files', 'Firefox'], names('fi'));
assertList('command named after an app in the results is hidden',
           ['Spotify'], names('spot'));
assertList('program started through a wrapper is hidden behind its app',
           ['Tenacity'], names('tena'));
assertList('launcher named after the app hidden, other programs kept',
           ['deluge-console', 'Deluge'], names('delu'));
assertList('app name without spaces covers its command', ['VSCodium'], names('vsc'));
assertList('app name with spaces covers its dashed command', ['Sound Recorder'], names('sound'));

assertList('wrapper executables (env, sh, flatpak...) do not hide the command of the same name',
           ['env', 'Environment Editor'], names('env'));

// Suggestion shape
let suggestions = RunCompletion.buildSuggestions('lso', { apps: APPS, commands: COMMANDS },
                                                 { limit: 0 });
assertEquals('command kind', 'command', suggestions[0].kind);
assertEquals('command completion adds a space', 'lsof ', suggestions[0].completion);
suggestions = RunCompletion.buildSuggestions('fire', { apps: APPS, commands: COMMANDS },
                                             { limit: 0 });
assertEquals('app kind', 'app', suggestions[0].kind);
assertEquals('app detail defaults to the executable', 'firefox', suggestions[0].detail);
assertEquals('app payload kept', 'Firefox', suggestions[0].payload.id);
suggestions = RunCompletion.buildSuggestions('spot', { apps: APPS, commands: COMMANDS },
                                             { limit: 0 });
assertEquals('explicit app detail kept', 'com.spotify.Client',
             suggestions.find(s => s.kind === 'app').detail);

// Limit
assertEquals('limit applied', 2, names('l', { limit: 2 }).length);
assertEquals('limit 0 means no limit', true, names('l').length > 2);

// Favorites on an empty entry
let favorites = RunCompletion.favoriteSuggestions(records(['Terminal', 'Firefox']));
assertList('all favorites, in favorites order', ['Terminal', 'Firefox'], favorites.map(s => s.name));
assertEquals('a favorite is an app suggestion', 'app', favorites[0].kind);
assertEquals('favorite payload kept', 'Terminal', favorites[0].payload.id);
assertEquals('favorite detail kept', 'gnome-terminal', favorites[0].detail);
assertList('no favorites, no suggestions', [], RunCompletion.favoriteSuggestions(APPS));
assertList('missing rank is not a favorite', [],
           RunCompletion.favoriteSuggestions([RunCompletion.makeAppRecord({ name: 'X' }, null)]));

// Favorites first while typing
assertList('matching favorite first, then the usual ranking',
           ['Firefox', 'fig', 'fish', 'Files'],
           names('fi', { favorites: ['Firefox'], favoritesFirst: true }));
assertList('favorites ignored unless favoritesFirst',
           ['fig', 'fish', 'Files', 'Firefox'], names('fi', { favorites: ['Firefox'] }));
assertList('matching favorites ranked among themselves by match',
           ['Files', 'Firefox', 'fig', 'fish'],
           names('fi', { favorites: ['Firefox', 'Files'], favoritesFirst: true }));
assertList('favorite that does not match is not shown',
           ['ls', 'lsof', 'lsblk'], names('ls', { favorites: ['Terminal'], favoritesFirst: true }));
assertList('limit keeps the favorites first',
           ['Firefox'], names('fi', { favorites: ['Firefox'], favoritesFirst: true, limit: 1 }));
assertList('command of a favorite is still hidden behind it',
           ['Firefox'], names('fire', { favorites: ['Firefox'], favoritesFirst: true }));
