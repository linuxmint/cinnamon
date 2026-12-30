// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const GObject = imports.gi.GObject;
const Pango = imports.gi.Pango;
const Mainloop = imports.mainloop;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;

const FileUtils = imports.misc.fileUtils;
const Main = imports.ui.main;
const Dialog = imports.ui.dialog;
const ModalDialog = imports.ui.modalDialog;
const CinnamonEntry = imports.ui.cinnamonEntry;
const Util = imports.misc.util;
const History = imports.misc.history;
const RunCompletion = imports.misc.runCompletion;
const AppFavorites = imports.ui.appFavorites;

const MAX_FILE_DELETED_BEFORE_INVALID = 10;

const HISTORY_KEY = 'command-history';

const LOCKDOWN_SCHEMA = 'org.cinnamon.desktop.lockdown';
const DISABLE_COMMAND_LINE_KEY = 'disable-command-line';

const TERMINAL_SCHEMA = 'org.cinnamon.desktop.default-applications.terminal';
const EXEC_KEY = 'exec';
const EXEC_ARG_KEY = 'exec-arg';

const SHOW_COMPLETIONS_KEY = 'run-dialog-show-completions';
const ALIASES_KEY = 'run-dialog-aliases';

const SMART_COMPLETION_KEY = 'run-dialog-smart-completion';
const MAX_RESULTS_KEY = 'run-dialog-max-results';
const SHOW_FAVORITES_KEY = 'run-dialog-show-favorites';

const MAX_COMPLETIONS = 40;

const SUGGESTION_ICON_SIZE = 24;
const SUGGESTION_DELAY = 150;
const SUGGESTION_ICONS = {
    command: 'utilities-terminal-symbolic',
    directory: 'folder-symbolic',
    file: 'text-x-generic-symbolic'
};

const NAVIGATE_TYPE_NONE = 0;
const NAVIGATE_TYPE_TAB = 1;
const NAVIGATE_TYPE_ARROW = 2;

const UP = 1;
const DOWN = 2;

const DEVEL_COMMANDS = { 'lg': x => Main.createLookingGlass().open(),
                         'r': x => Main.restartCinnamon(true),
                         'restart': x => Main.restartCinnamon(true),
                         'debugexit': x => Meta.quit(Meta.ExitCode.ERROR),
                         'rt': x => Main.themeManager._changeTheme() };

const X11_ONLY_COMMANDS = ['r', 'restart'];

/**
 * completeCommand:
 * @text (string): initial string to complete.
 *
 * This function finds possible command completions for @text. @text is first
 * split at whitespaces, and completion is performed on the last segment. Note
 * that this currently does not recognize escaped whitespaces.
 *
 * If the last segment starts with a `/`, then it is considered to be an
 * absolute path. Otherwise, if it is the first segment (ie. there is only one
 * segment), it will be treated as a path relative to the home directory or a
 * path relative to an element of `PATH`.  Finally, if it is not an absolute
 * path and not a first segment, it will be treated as a path relative to the
 * home directory.
 *
 * To perform the completion, first the directory of the last segment is
 * calculated. For example, if the last segment is `/foo/bar/hel`, then the
 * directory is `/foo/bar/`. Then everything in the directory is listed, and
 * it checks which items starts with `hel`. All the items will then be listed
 * in the `completions` array. The common part of all possible completions is
 * put in the `postfix` variable, and the tuple `[postfix, completions]` is
 * returned.
 *
 * It is important to note that the returned variables are just the part added
 * by completion. So if `/foo/bar/hel` completes to `/foo/bar/hello`, then `lo`
 * is returned, instead of `/foo/bar/hello`. This is the case for both the
 * `postfix` and `completions` part.
 *
 * A special case is when the last segment is empty. In this case, an empty
 * tuple is returned.
 *
 * Returns (array): The tuple `[postfix, completions]`.
 */
function completeCommand(text) {
    // Replace an escaped space "\ " with a random unicode character, find the
    // last space, and then restore "\ " since we don't want to split at escaped strings
    let last = text.replace(/\\ /g, '\uf001').match(/[^ ]*$/)[0].replace(/\uf001/g, '\\ ');
    if (last.length == 0)
        return ["",[]];

    let last_path = last.replace(/[^/]*$/, "");
    let paths = [];
    if (last.charAt(0) == '/') {
        // Match absolute path
        paths = [last_path];
    } else if (last.length != text.length) {
        // Match filename in home directory
        paths = [GLib.build_filenamev([GLib.get_home_dir(), last_path])];
    } else {
        // Match file in path or home directory
        paths = GLib.getenv('PATH').split(':');
        paths.push(GLib.get_home_dir());
        paths = paths.map(x => GLib.build_filenamev([x, last_path]));
    }

    let results = [];
    paths.forEach(function(path) {
        try {
            let file = Gio.File.new_for_path(path);
            let fileEnum = file.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
            let info;

            while ((info = fileEnum.next_file(null))) {
                let name = last_path + info.get_name();
                // Escape strings
                name = name.replace(/ /g, "\\ ")

                if (info.get_file_type() == Gio.FileType.DIRECTORY)
                    name += "/";
                else
                    name += " ";

                if (name.slice(0, last.length) == last)
                    results.push(name);
            }
        } catch (e) {
        }
    });

    if (results.length == 0) return ["", []];

    let common = results.reduce(function(s1, s2) {
        let k = last.length;
        let max = Math.min(s1.length, s2.length);

        while (k < max && s1[k] == s2[k]) k++;

        return s1.substr(0, k);
    });

    return [common.substring(last.length, common.length), results.map(x => x.substring(last.length, x.length))];
}

var RunDialog = GObject.registerClass(
class RunDialog extends ModalDialog.ModalDialog {
    _init() {
        super._init({
            styleClass: 'run-dialog',
            destroyOnClose: false,
        });

        this._lockdownSettings = new Gio.Settings({ schema_id: LOCKDOWN_SCHEMA });
        this._terminalSettings = new Gio.Settings({ schema_id: TERMINAL_SCHEMA });
        global.settings.connect('changed::development-tools', () =>  {
            this._enableInternalCommands = global.settings.get_boolean('development-tools');
        });
        this._enableInternalCommands = global.settings.get_boolean('development-tools');

        global.display.connect('restart', () => this.close());

        let title = _("Run a Command");

        let content = new Dialog.MessageDialogContent({ title });
        this.contentLayout.add_actor(content);

        let entry = new St.Entry({ style_class: 'run-dialog-entry' });
        CinnamonEntry.addContextMenu(entry);

        this._entryText = entry.clutter_text;
        this._oldText = "";
        content.add_child(entry);
        this.setInitialKeyFocus(this._entryText);

        this._completionBox = new St.Label({style_class: 'run-dialog-completion-box'});
        content.add_child(this._completionBox);
        this._completionSelected = 0;

        // Smart completion: live list of applications, commands and paths
        this._suggestionList = new St.BoxLayout({
            vertical: true,
            style_class: 'run-dialog-suggestion-list'
        });
        this._suggestionView = new St.ScrollView({
            style_class: 'run-dialog-suggestions',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC
        });
        this._suggestionView.add_actor(this._suggestionList);
        this._suggestionView.hide();
        content.add_child(this._suggestionView);

        this._smart = false;
        this._suggestions = [];
        this._suggestionRows = [];
        this._selected = -1;
        this._typedText = '';
        this._settingText = false;
        this._skipNextRefresh = false;
        this._refreshTimer = 0;
        this._appRecords = [];
        this._commandNames = [];
        this._maxResults = MAX_COMPLETIONS;
        this._showFavorites = false;

        let defaultDescriptionText = _("Press ESC to close");

        this._descriptionLabel = new St.Label({
            style_class: 'run-dialog-description',
            text: defaultDescriptionText
        });
        this._descriptionLabel.clutter_text.line_wrap = true;
        this._descriptionLabel.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        content.add_child(this._descriptionLabel);

        this._commandError = false;

        this._entryText.connect('key-press-event', this._onKeyPress.bind(this));
        this._entryText.connect('text-changed', this._onTextChanged.bind(this));
        this._entryText.connect('key-release-event', (o, e) => {
            // Any history change from the key press has happened by now
            this._skipNextRefresh = false;

            let symbol = e.get_key_symbol();
            if ((symbol === Clutter.KEY_Super_L || symbol === Clutter.KEY_Super_R) && Main.isModifierTap(symbol)) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._history = new History.HistoryManager({
            gsettingsKey: HISTORY_KEY,
            entry: this._entryText,
            deduplicate: true
        });

        this._updateCompletionTimer = 0;
     }

    _onKeyPress(o, e) {
        if (this._smart)
            return this._onKeyPressSmart(o, e);
        return this._onKeyPressLegacy(o, e);
    }

    // Runs the entry text, in a terminal when Ctrl is held, and closes the
    // dialog unless the command failed.
    _runEntry(text, event) {
        this.popModal();
        if (Cinnamon.get_event_state(event) & Clutter.ModifierType.CONTROL_MASK)
            this._run(text, true);
        else
            this._run(text, false);
        if (!this._commandError)
            this.close();
        else {
            if (!this.pushModal())
                this.close();
        }
    }

    _onKeyPressLegacy(o, e) {
        let symbol = e.get_key_symbol();
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter) {
            if (o.get_text().trim() == "") {
                return false;
            }

            /* When enter is hit with completions open, if the current selection
             * is a folder, open that folder immediately.  Otherwise, just close
             * the completion box - the user can add an argument to the command
             * they selected (there's already a space provided) */
            if (this._completionBox.visible && !o.get_text().endsWith("/")) {
                this._completionSelected = 0;
                this._completionBox.hide();
                this._entryText.set_selection_bound(-1);
                this._entryText.set_cursor_position(-1);
                this._oldText = "";
                return true;
            }

            this._runEntry(o.get_text(), e);
            return true;
        }
        if (symbol === Clutter.KEY_Escape) {
            this.close();
            return true;
        }
        if (symbol === Clutter.KEY_Tab) {
            this._updateCompletions(NAVIGATE_TYPE_TAB);
            return true;
        }

        if (this._completionBox.visible) {
            if (symbol === Clutter.KEY_Up) {
                this._updateCompletions(NAVIGATE_TYPE_ARROW, UP);
                return true;
            } else if (symbol === Clutter.KEY_Down) {
                this._updateCompletions(NAVIGATE_TYPE_ARROW, DOWN);
                return true;
            }
        }

        if (symbol === Clutter.KEY_BackSpace) {
            this._completionSelected = 0;
            this._completionBox.hide();
            this._oldText = "";
        }
        if (this._completionBox.get_text() != "" &&
                this._completionBox.visible) {
            if (this._updateCompletionTimer) {
                Mainloop.source_remove(this._updateCompletionTimer);
                this._updateCompletionTimer = 0;
            }

            this._updateCompletionTimer = Mainloop.timeout_add(200, this._updateCompletions.bind(this));
            return false;
        }
        return false;
    }

    // There is different behaviour depending on whether this is called due to
    // pressing tab or other keys.
    _updateCompletions(nav_type=NAVIGATE_TYPE_NONE, direction=DOWN) {
        this._updateCompletionTimer = 0;

        let text = this._expandHome(this._entryText.get_text());

        /* If update is caused by user pressing key, and the user just finished
         * a directory path, don't provide new predictions. For example, the
         * user might have asked for completions when typing /home/us.
         * Completions provided might be /home/user/ and /home/user2/.
         *
         * If user later types "er/" and the text is now /home/user/, then do
         * not perform completions, since completions will list all files in
         * /home/user/, which is unexpected.
         */
        if (!nav_type && text.charAt(text.length - 1) == "/") {
            this._completionBox.hide();
            this._oldText = "";
            return;
        }

        // Current suggested completion is selected. Do not include in query.
        text = text.slice(0, text.lastIndexOf(this._entryText.get_selection()));

        /* If update is caused by user typing "tab" and no text has changed
         * since then, cycle through available completions.
         */
        if (this._oldText == text && nav_type && this._completionBox.visible) {
            if ((nav_type == NAVIGATE_TYPE_ARROW && direction == DOWN) || nav_type == NAVIGATE_TYPE_TAB) {
                this._completionSelected ++;
                this._completionSelected %= this._completions.length;
                this._showCompletions(text);
                return;
            } else { // nav_type was > 0 and not tab, and not down, so navigate UP.
                if (this._completionSelected > 0) {
                    this._completionSelected --;
                }

                this._showCompletions(text);
                return;
            }
        }

        this._oldText = text;

        let [postfix, completions] = completeCommand(text);
        // Keep completions to use for when scrolling, since reading filesystem
        // every time we scroll lags a lot.
        this._completions = completions;

        /* If tab is pressed and there is a common part among all possible
         * completions, append that common part and stop. Otherwise, list all
         * possible completions. If there is no possible completion, then hide
         * completion box.
         */
        if (postfix.length > 0 && nav_type == NAVIGATE_TYPE_TAB) {
            this._entryText.set_text(text + postfix);
        } else if (completions.length > 0 &&
                global.settings.get_boolean(SHOW_COMPLETIONS_KEY)) {
            this._completionSelected = 0;
            this._completionBox.show();
            this._showCompletions(text);
        } else {
            this._completionBox.hide();
            this._oldText = "";
        }
    }

    _expandHome(text) {
        if (text.charAt(0) == '~') {
            text = text.slice(1);
            return GLib.build_filenamev([GLib.get_home_dir(), text]);
        }

        return text;
    }

    _showCompletions(orig) {
        /* Show a list of possible completions, and allow users to scroll
         * through them. The scrolling mechanism is done in _updateCompletions,
         * which provides the current selected index in
         * this._completionSelected. We simply have to mark this bold in our
         * list to denote selection, and display it in the entryText (and
         * select it).
         *
         * Show at most MAX_COMPLETIONS=40 completions. If there are too many,
         * replace with "...", and display only the 40 elements near the
         * current item. The current item should be 5 items away from the
         * bottom of the list if possible.
         */

        let text = "";
        let i = Math.max(0, Math.min(this._completionSelected - MAX_COMPLETIONS + 5, this._completions.length - MAX_COMPLETIONS));
        let end = Math.min(i + MAX_COMPLETIONS, this._completions.length);

        if (i > 0) {
            text = "...\n";
            i++;
        }

        if (end < this._completions.length)
            end--;

        for (; i < end; i++) {
            if (i == this._completionSelected) {
                text = text + "<b>" + orig + this._completions[i] + "</b>" + "\n";
                this._entryText.set_text(orig + this._completions[i]);
            } else {
                text = text + orig + this._completions[i] + "\n";
            }
        }

        if (end < this._completions.length)
            text += "...\n";

        this._completionBox.clutter_text.set_markup(text);
        this._entryText.set_selection(-1, orig.length);
    }

    /* Smart completion
     *
     * While typing, a list of suggestions is shown below the entry: installed
     * applications and commands from PATH for the first word, files and
     * folders otherwise. With "Show favorites", the favorite applications are
     * listed while nothing is typed, and come first among the suggestions. Nothing is selected until the user presses Down or
     * Tab, so Enter runs what was typed. A selected application is launched
     * on Enter; a selected command or path is put in the entry.
     */

    _onKeyPressSmart(o, e) {
        let symbol = e.get_key_symbol();
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter)
            return this._onEnterSmart(e);

        if (symbol === Clutter.KEY_Escape) {
            this.close();
            return true;
        }

        if (symbol === Clutter.KEY_Tab) {
            this._onTabSmart();
            return true;
        }

        if (this._suggestionView.visible) {
            if (symbol === Clutter.KEY_Down) {
                this._moveSelection(1);
                return true;
            }
            if (symbol === Clutter.KEY_Up && this._selected >= 0) {
                this._moveSelection(-1);
                return true;
            }
        }

        // Up and Down left to the history manager: don't pop up suggestions
        // for the history item it puts in the entry.
        if (symbol === Clutter.KEY_Up || symbol === Clutter.KEY_Down)
            this._skipNextRefresh = true;

        return false;
    }

    _onEnterSmart(event) {
        let text = this._entryText.get_text();
        let selected = this._selected >= 0 ? this._suggestions[this._selected] : null;

        if (selected && selected.kind === 'app') {
            this._launchApp(selected.payload);
            return true;
        }

        /* A selected command or file is already in the entry: close the list
         * so arguments can be added. A selected folder is opened. */
        if (selected && !text.endsWith('/')) {
            this._clearSuggestions();
            this._entryText.set_cursor_position(-1);
            return true;
        }

        if (text.trim() == '')
            return false;

        this._clearSuggestions();
        this._runEntry(text, event);
        return true;
    }

    _onTabSmart() {
        // As before: first complete the part all matching files share...
        if (this._selected < 0) {
            let text = this._expandHome(this._entryText.get_text());
            let [postfix] = completeCommand(text);
            if (postfix.length > 0) {
                this._entryText.set_text(text + postfix);
                return;
            }
        }

        // ...then cycle through the suggestions.
        if (this._suggestionView.visible)
            this._moveSelection(1);
    }

    _onTextChanged() {
        if (!this._smart || this._settingText)
            return;

        this._removeRefreshTimer();

        if (this._skipNextRefresh) {
            this._skipNextRefresh = false;
            this._clearSuggestions();
            return;
        }

        this._typedText = this._entryText.get_text();
        this._setSelected(-1);
        this._refreshTimer = Mainloop.timeout_add(SUGGESTION_DELAY, () => {
            this._refreshTimer = 0;
            this._refreshSuggestions();
            return false;
        });
    }

    _removeRefreshTimer() {
        if (this._refreshTimer) {
            Mainloop.source_remove(this._refreshTimer);
            this._refreshTimer = 0;
        }
    }

    _loadSmartSources() {
        this._maxResults = global.settings.get_int(MAX_RESULTS_KEY);
        this._showFavorites = global.settings.get_boolean(SHOW_FAVORITES_KEY);

        // Position of each favorite application, by app id
        let favoriteRanks = new Map();
        if (this._showFavorites) {
            AppFavorites.getAppFavorites().getFavorites().forEach((app, rank) => {
                favoriteRanks.set(app.get_id(), rank);
            });
        }

        this._appRecords = Cinnamon.AppSystem.get_default().get_all().map(app => {
            let rank = favoriteRanks.get(app.get_id());
            return this._makeAppRecord(app, rank === undefined ? -1 : rank);
        });
        this._commandNames = this._loadCommandNames();
    }

    _makeAppRecord(app, favoriteRank) {
        let info = app.get_app_info();
        let argv = [];
        let executable = '';

        if (info) {
            let commandline = info.get_commandline();
            if (commandline) {
                try {
                    [, argv] = GLib.shell_parse_argv(commandline);
                } catch (e) {
                    argv = [];
                }
            }

            let exec = info.get_executable();
            if (exec)
                executable = GLib.path_get_basename(exec);
        }

        return RunCompletion.makeAppRecord({
            name: app.get_name(),
            keywords: app.get_keywords(),
            description: app.get_description(),
            argv,
            executable,
            // The program of a flatpak is its id, already shown this way.
            detail: app.get_is_flatpak() ? app.get_flatpak_app_id() || '' : '',
            favoriteRank
        }, app);
    }

    // Names of the executable files in PATH, read once per opening of the
    // dialog so typing never touches the disk.
    _loadCommandNames() {
        let names = new Set();
        let dirs = (GLib.getenv('PATH') || '').split(':');

        for (let dir of dirs) {
            if (dir.length == 0)
                continue;

            try {
                let enumerator = Gio.File.new_for_path(dir).enumerate_children(
                    'standard::name,standard::type,access::can-execute',
                    Gio.FileQueryInfoFlags.NONE, null);
                let info;

                while ((info = enumerator.next_file(null))) {
                    if (info.get_file_type() != Gio.FileType.DIRECTORY &&
                        info.get_attribute_boolean('access::can-execute'))
                        names.add(info.get_name());
                }
                enumerator.close(null);
            } catch (e) {
                // Missing or unreadable PATH entry
            }
        }

        return Array.from(names);
    }

    _refreshSuggestions() {
        let text = this._typedText;

        if (!global.settings.get_boolean(SHOW_COMPLETIONS_KEY)) {
            this._clearSuggestions();
            return;
        }

        // Nothing typed: the favorite applications, if they are to be shown
        if (text.trim() == '') {
            if (this._showFavorites)
                this._showSuggestions(RunCompletion.favoriteSuggestions(this._appRecords));
            else
                this._clearSuggestions();
            return;
        }

        let suggestions;
        if (RunCompletion.isCommandPosition(text)) {
            suggestions = RunCompletion.buildSuggestions(text, {
                apps: this._appRecords,
                commands: this._commandNames
            }, {
                limit: this._maxResults,
                favoritesFirst: this._showFavorites
            });
        } else {
            suggestions = this._pathSuggestions(text);
        }

        this._showSuggestions(suggestions);
    }

    // Files and folders completing the last word of @text, as found by
    // completeCommand().
    _pathSuggestions(text) {
        let expanded = this._expandHome(text);
        let [, completions] = completeCommand(expanded);

        let suggestions = completions.map(completion => {
            let full = expanded + completion;
            let isDirectory = completion.endsWith('/');
            let name = full.replace(/[ /]$/, '').replace(/\\ /g, ' ');
            name = name.slice(name.lastIndexOf('/') + 1);

            return {
                kind: isDirectory ? 'directory' : 'file',
                name: isDirectory ? name + '/' : name,
                detail: '',
                completion: full,
                payload: null
            };
        });

        suggestions.sort((a, b) => a.name.localeCompare(b.name));
        return suggestions.slice(0, this._maxResults);
    }

    _showSuggestions(suggestions) {
        this._clearSuggestions();

        if (suggestions.length == 0)
            return;

        this._suggestions = suggestions;
        this._suggestionRows = suggestions.map((suggestion, index) => {
            let row = this._createSuggestionRow(suggestion, index);
            this._suggestionList.add_child(row);
            return row;
        });

        this._suggestionView.vscroll.adjustment.value = 0;
        this._suggestionView.show();
    }

    _createSuggestionRow(suggestion, index) {
        let row = new St.BoxLayout({
            style_class: 'run-dialog-suggestion',
            reactive: true,
            track_hover: true
        });

        let icon;
        if (suggestion.kind === 'app') {
            icon = suggestion.payload.create_icon_texture(SUGGESTION_ICON_SIZE);
        } else {
            icon = new St.Icon({
                icon_name: SUGGESTION_ICONS[suggestion.kind],
                icon_size: SUGGESTION_ICON_SIZE,
                icon_type: St.IconType.SYMBOLIC
            });
        }
        row.add_child(new St.Bin({ style_class: 'run-dialog-suggestion-icon', child: icon }));

        row.add_child(new St.Label({
            style_class: 'run-dialog-suggestion-name',
            text: suggestion.name,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        }));

        if (suggestion.detail) {
            row.add_child(new St.Label({
                style_class: 'run-dialog-suggestion-detail',
                text: suggestion.detail,
                y_align: Clutter.ActorAlign.CENTER
            }));
        }

        // A click does what Enter does on the row
        row.connect('button-release-event', (actor, event) => {
            if (event.get_button() != Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;

            this._setSelected(index);
            this._onEnterSmart(event);
            return Clutter.EVENT_STOP;
        });

        return row;
    }

    _clearSuggestions() {
        this._removeRefreshTimer();
        this._suggestionList.destroy_all_children();
        this._suggestions = [];
        this._suggestionRows = [];
        this._selected = -1;
        this._suggestionView.hide();
    }

    // Moves the selection by @delta, wrapping from the last row to the
    // first. Moving up from the first row returns to what was typed.
    _moveSelection(delta) {
        let count = this._suggestions.length;
        if (count == 0)
            return;

        let index = this._selected + delta;
        if (index >= count)
            index = 0;
        if (index < -1)
            index = -1;

        this._setSelected(index);
    }

    _setSelected(index) {
        let previous = this._suggestionRows[this._selected];
        if (previous)
            previous.remove_style_pseudo_class('selected');

        this._selected = index;

        let row = this._suggestionRows[index];
        if (!row) {
            // Back to no selection: show what was typed again
            if (previous)
                this._setEntryText(this._typedText);
            return;
        }

        row.add_style_pseudo_class('selected');
        this._scrollToRow(row);

        // Applications don't change the entry: Enter launches them. Commands
        // and paths are put in the entry, like the legacy completion does.
        let suggestion = this._suggestions[index];
        this._setEntryText(suggestion.kind === 'app' ? this._typedText : suggestion.completion);
    }

    _setEntryText(text) {
        if (this._entryText.get_text() == text)
            return;

        this._settingText = true;
        this._entryText.set_text(text);
        this._settingText = false;
        this._entryText.set_cursor_position(-1);
    }

    _scrollToRow(row) {
        let adjustment = this._suggestionView.vscroll.adjustment;
        let top = row.y;
        let bottom = row.y + row.height;

        if (top < adjustment.value)
            adjustment.value = top;
        else if (bottom > adjustment.value + adjustment.page_size)
            adjustment.value = bottom - adjustment.page_size;
    }

    _launchApp(app) {
        this.close();
        try {
            app.open_new_window(-1);
        } catch (e) {
            global.logError('Run dialog: failed to launch ' + app.get_id() + ': ' + e.message);
        }
    }

    _run(input, inTerminal) {
        input = input.trim();
        this._history.addItem(input);
        this._commandError = false;
        if (this._enableInternalCommands && input in DEVEL_COMMANDS) {
            if (Meta.is_wayland_compositor() && X11_ONLY_COMMANDS.includes(input)) {
                this._showError(_("Restart not currently supported in Wayland sessions."));
                return;
            }

            /* Delay 10ms past the modalDialog's openAndCloseTime to ensure the dialog
            * is closed before doing something disruptive like restarting cinnamon */
            Mainloop.timeout_add(this.openAndCloseTime + 10, ()=>DEVEL_COMMANDS[input]());
            return;
        }

        input = this._expandHome(input);

        // Aliases is a list of strings of the form a:b, where an instance of
        // "a" is to be replaced with "b". Replacement is only performed on the
        // first word
        let aliases = global.settings.get_strv(ALIASES_KEY);
        let split = input.split(" ");
        for (let i = 0; i < aliases.length; i++) {
            if (split[0] == aliases[i].split(":")[0]) {
                split[0] = aliases[i].split(":")[1];
                break;
            }
        }
        let command = split.join(" ");

        try {
            if (inTerminal) {
                let exec = this._terminalSettings.get_string(EXEC_KEY);
                let execArg = this._terminalSettings.get_string(EXEC_ARG_KEY);
                command = exec + ' ' + execArg + ' ' + input;
            }
            Util.spawnCommandLineAsync(command, null, null);
        } catch (e) {
            // Mmmh, that failed - see if @input matches an existing file
            let path = null;

            if (input.charAt(0) == '/') {
                path = input;
            } else {
                path = GLib.build_filenamev([GLib.get_home_dir(), input]);
            }

            if (path && GLib.file_test(path, GLib.FileTest.EXISTS)) {
                let file = Gio.file_new_for_path(path);
                try {
                    Gio.app_info_launch_default_for_uri(file.get_uri(),
                            global.create_app_launch_context());
                } catch (e) {
                    // The exception from gjs contains an error string like:
                    //     Error invoking Gio.app_info_launch_default_for_uri: No application
                    //     is registered as handling this file
                    // We are only interested in the part after the first colon.
                    let message = e.message.replace(/[^:]*: *(.+)/, '$1');
                    this._showError(message);
                }
            } else {
                this._showError(e.message);
            }
        }
    }

    _showError(message) {
        this._commandError = true;

        this._descriptionLabel.set_text(message.trim());
        this._descriptionLabel.add_style_class_name('error');
    }

    open() {
        this._smart = global.settings.get_boolean(SMART_COMPLETION_KEY);
        this._clearSuggestions();
        this._typedText = '';
        this._skipNextRefresh = false;

        this._history.lastItem();
        this._descriptionLabel.set_text(_("Press ESC to close"));
        this._descriptionLabel.remove_style_class_name('error');
        this._entryText.set_text('');
        this._completionBox.hide();
        this._commandError = false;

        if (this._lockdownSettings.get_boolean(DISABLE_COMMAND_LINE_KEY))
            return;

        if (this._smart) {
            this._loadSmartSources();
            // Shows the favorites, if they are to be shown
            this._refreshSuggestions();
        }

        super.open();
    }

    close(timestamp) {
        this._removeRefreshTimer();
        super.close(timestamp);
    }
});
