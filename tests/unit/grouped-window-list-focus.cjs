// Run with node tests/unit/grouped-window-list-focus.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dir = path.resolve(__dirname,
    '../../files/usr/share/cinnamon/applets/grouped-window-list@cinnamon.org');
const display = { focus_window: null };
const actions = [];
const imports = {
    gi: { Cinnamon: { get_event_state: () => 0 }, Clutter: { ModifierType: {} } },
    ui: {
        applet: { Applet: class {} }, settings: {},
        main: { activateWindow: win => actions.push(win) },
        extension: { getCurrentExtension: () => ({ imports: {
            state: {}, menus: {}, constants: {}, appGroup: {}, workspace: {}
        } }) }
    },
    misc: { signalManager: {}, util: {} }
};
const global = { display, get_current_time: () => 1, workspace_manager: { get_active_workspace_index: () => 0 } };

function loadPrototype(file, className) {
    const source = path.join(dir, file);
    const context = vm.createContext({ imports, global });
    vm.runInContext(fs.readFileSync(source, 'utf8'), context, { filename: source });
    return vm.runInContext(className, context).prototype;
}

const dialog = {};
const parent = {
    minimized: false,
    appears_focused: true,
    has_focus() { return display.focus_window === this; },
    is_ancestor_of_transient: win => win === dialog,
    minimize: () => actions.push('minimize'),
    unminimize: () => actions.push('unminimize'),
    get_workspace: () => ({ index: () => 0 })
};
const group = Object.create(loadPrototype('appGroup.js', 'AppGroup'));
group.groupState = { pressed: true, lastFocused: parent, metaWindows: [parent] };
group.state = { settings: { leftClickAction: 2 }, trigger: name => actions.push(name) };
group.actor = { remove_style_pseudo_class() {}, add_style_pseudo_class() {} };
function click() {
    group.onAppButtonRelease(group.actor, { get_button: () => 1 });
}

display.focus_window = parent;
click();
assert.deepEqual(actions.splice(0), ['minimize'], 'minimize an active window');

// An attached dialog can leave the parent looking focused in the background.
display.focus_window = {};
parent.minimized = true;
click();
assert.deepEqual(actions.splice(0), [parent], 'restore a minimized parent');
group.windowHandle();
assert.deepEqual(actions.splice(0), ['unminimize', parent], 'restore via the number shortcut');
parent.minimized = false;
click();
assert.deepEqual(actions.splice(0), [parent], 'raise a covered parent');

// With attachment disabled, only the dialog reports focus.
display.focus_window = dialog;
parent.appears_focused = false;
click();
assert.deepEqual(actions.splice(0), ['minimize'], 'minimize with a focused dialog');

group.state.settings.leftClickAction = 3;
const sibling = {};
group.groupState.metaWindows.push(sibling);
click();
assert.deepEqual(actions.splice(0), ['cycleWindows'], 'cycle when a dialog has focus');
group.windowHandle();
assert.deepEqual(actions.splice(0), [sibling], 'cycle via the number shortcut');
display.focus_window = {};
parent.appears_focused = true;
click();
assert.deepEqual(actions.splice(0), [parent], 'raise the last window before cycling');

// A skipped dialog can gain focus without a notification on its parent.
const applet = Object.create(loadPrototype('applet.js', 'GroupedWindowListApplet'));
applet.getCurrentWorkspace = () => ({ appGroups: [group] });
group.onFocusWindowChange = win => actions.push(win);
parent.is_skip_taskbar = () => false;
display.focus_window = parent;
applet.onTransientFocus();
assert.deepEqual(actions, [], 'ordinary focus is already handled by the window');
const skipped = owner => ({ is_skip_taskbar: () => true, get_transient_for: () => owner });
display.focus_window = skipped(null);
applet.onTransientFocus();
assert.deepEqual(actions, [], 'ignore a skipped window without a parent');
display.focus_window = skipped(skipped(parent));
applet.onTransientFocus();
assert.deepEqual(actions, [parent], 'route nested dialog focus to the parent button');

console.log('PASS: grouped window list activation, minimization and cycling');
