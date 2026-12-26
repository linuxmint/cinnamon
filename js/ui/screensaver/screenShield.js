// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const GObject = imports.gi.GObject;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;

const LoginManager = imports.misc.loginManager;
const Util = imports.misc.util;
const Main = imports.ui.main;
const Tooltips = imports.ui.tooltips;
const UnlockDialog = imports.ui.screensaver.unlockDialog;
const ClockWidget = imports.ui.screensaver.clockWidget;
const AlbumArtWidget = imports.ui.screensaver.albumArtWidget;
const InfoPanel = imports.ui.screensaver.infoPanel;
const NameBlocker = imports.ui.screensaver.nameBlocker;

const SCREENSAVER_SCHEMA = 'org.cinnamon.desktop.screensaver';
const POWER_SCHEMA = 'org.cinnamon.settings-daemon.plugins.power';
const FADE_TIME = 200;
const MOTION_THRESHOLD = 100;

const FLOAT_TIMER_INTERVAL = 30;
const DEBUG_FLOAT = false;  // Set to true for 5-second intervals during development

const MAX_SCREENSAVER_WIDGETS = 3;
const WIDGET_LOAD_DELAY = 1000;

var _debug = false;

function _log(msg) {
    if (_debug)
        global.log(msg);
}

var _widgetRegistry = [];

/**
 * registerScreensaverWidget:
 * @widgetClass: Widget class to register (must extend ScreensaverWidget)
 *
 * Register a screensaver widget. Extensions can use this to add custom widgets.
 * Returns true if registered, false if registry is full or already registered.
 */
function registerScreensaverWidget(widgetClass) {
    if (_widgetRegistry.length >= MAX_SCREENSAVER_WIDGETS) {
        global.logWarning(`ScreenShield: Cannot register widget - registry full (max ${MAX_SCREENSAVER_WIDGETS})`);
        return false;
    }

    if (_widgetRegistry.includes(widgetClass)) {
        global.logWarning('ScreenShield: Widget class already registered');
        return false;
    }

    _widgetRegistry.push(widgetClass);
    _log(`ScreenShield: Registered widget class (total: ${_widgetRegistry.length})`);
    return true;
}

/**
 * deregisterScreensaverWidget:
 * @widgetClass: Widget class to deregister
 *
 * Deregister a screensaver widget. Extensions can use this to remove/replace widgets.
 * Returns true if deregistered, false if not found.
 */
function deregisterScreensaverWidget(widgetClass) {
    let index = _widgetRegistry.indexOf(widgetClass);
    if (index === -1) {
        global.logWarning('ScreenShield: Widget class not found in registry');
        return false;
    }

    _widgetRegistry.splice(index, 1);
    _log(`ScreenShield: Deregistered widget class (total: ${_widgetRegistry.length})`);
    return true;
}

const State = {
    HIDDEN: 0,      // Screensaver not active
    SHOWN: 1,       // Screensaver visible but not locked
    LOCKED: 2,      // Locked state (dialog hidden)
    UNLOCKING: 3    // Unlock dialog visible
};

class ShieldTooltip extends Tooltips.Tooltip {
    constructor(shield, item, text) {
        super(item, text);

        Main.uiGroup.remove_actor(this._tooltip);
        shield.add_child(this._tooltip);
    }

    show() {
        let [x, y] = this.item.get_transformed_position();
        let [width] = this.item.get_transformed_size();
        let [, natWidth] = this._tooltip.get_preferred_width(-1);
        let [, natHeight] = this._tooltip.get_preferred_height(natWidth);

        this._tooltip.set_position(Math.round(x + (width - natWidth) / 2),
                                   Math.round(y - natHeight));
        this._tooltip.show();
        this._tooltip.raise_top();
        this.visible = true;
    }
}

var ScreenShield = GObject.registerClass({
    Signals: {
        'locked': {},
        'unlocked': {}
    }
}, class ScreenShield extends St.Widget {
    _init(screenShieldGroup) {
        super._init({
            name: 'screenShield',
            style_class: 'screen-shield',
            important: true,
            visible: false,
            reactive: true,
            x: 0,
            y: 0,
            layout_manager: new Clutter.FixedLayout()
        });

        _debug = global.settings.get_boolean('debug-screensaver');

        // Register stock widgets (only do this once, on first init)
        if (_widgetRegistry.length === 0) {
            registerScreensaverWidget(ClockWidget.ClockWidget);
            registerScreensaverWidget(AlbumArtWidget.AlbumArtWidget);
        }

        this._state = State.HIDDEN;
        this._lockTimeoutId = 0;
        this._backgrounds = [];  // Array of background actors, one per monitor
        this._lastPointerMonitor = -1;  // Track which monitor pointer is on
        this._monitorsChangedId = 0;
        this._widgets = [];  // Array of screensaver widgets
        this._awayMessage = null;
        this._activationTime = 0;
        this._floatTimerId = 0;
        this._floatersNeedUpdate = false;
        this._usedAwakePositions = new Set();  // Track used awake positions (as "halign:valign" keys)
        this._usedAwakePositions.add(`${St.Align.MIDDLE}:${St.Align.MIDDLE}`);  // Reserved for unlock dialog
        this._usedFloatPositions = new Set();  // Track currently used float positions
        this._widgetLoadTimeoutId = 0;
        this._widgetLoadIdleId = 0;
        this._infoPanel = null;
        this._inhibitor = null;
        this._activationPending = false;
        this._deactivating = false;

        this._nameBlocker = new NameBlocker.NameBlocker();

        this._settings = new Gio.Settings({ schema_id: SCREENSAVER_SCHEMA });
        this._settings.connect('changed::lock-enabled', this._syncInhibitor.bind(this));
        this._powerSettings = new Gio.Settings({ schema_id: POWER_SCHEMA });

        let constraint = new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.ALL
        });
        this.add_constraint(constraint);

        this._screenShieldGroup = screenShieldGroup;
        this._screenShieldGroup.add_actor(this);

        this._backgroundLayer = new St.Widget({
            name: 'screenShieldBackground',
            style_class: 'screen-shield-background',
            important: true,
            reactive: false,
            x_expand: true,
            y_expand: true
        });
        this.add_child(this._backgroundLayer);

        this._dialog = new UnlockDialog.UnlockDialog(this);
        this._dialogBin = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        this._dialogBin.add_child(this._dialog);
        this.add_child(this._dialogBin);

        this._keyboardBox = new St.Widget({
            name: 'screensaverKeyboardBox',
            layout_manager: new Clutter.BinLayout(),
            visible: false,
            reactive: true
        });
        this.add_child(this._keyboardBox);
        this._oskVisible = false;

        this._bottomButtonLayout = new St.BoxLayout();
        this._keyboardBox.add_child(this._bottomButtonLayout);

        this._oskButton = new St.Button({
            style_class: 'icon-button',
            important: true,
            can_focus: true,
            reactive: true
        });
        this._oskButton.set_child(new St.Icon({ icon_name: 'xsi-input-keyboard-symbolic' }));
        this._oskButton.connect('clicked', this._toggleScreensaverKeyboard.bind(this));
        this._bottomButtonLayout.add_child(this._oskButton);
        new ShieldTooltip(this, this._oskButton, _("On-Screen keyboard"));

        this._screensaverSettings = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.screensaver' });
        if (this._screensaverSettings.get_boolean('user-switch-enabled') &&
            !Main.lockdownSettings.get_boolean('disable-user-switching')) {
            this._switchUserButton = new St.Button({
                style_class: 'icon-button',
                important: true,
                can_focus: true,
                reactive: true,
                icon_name: 'xsi-switch-user-symbolic',
            });
            this._bottomButtonLayout.add_child(this._switchUserButton);
            this._switchUserButton.connect('clicked', this._onSwitchUser.bind(this));
            new ShieldTooltip(this, this._switchUserButton, _("Switch User"));
        }

        global.focus_manager.add_group(this);

        this._capturedEventId = 0;
        this._lastMotionX = -1;
        this._lastMotionY = -1;

        this._loginManager = LoginManager.getLoginManager();
        this._loginManager.connect('prepare-for-sleep', this._prepareForSleep.bind(this));
        this._syncInhibitor();

        this._loginManager.connect('lock', this._onSessionLock.bind(this));
        this._loginManager.connect('unlock', this._onSessionUnlock.bind(this));
        this._loginManager.connect('active-changed', this._onSessionActiveChanged.bind(this));

        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed',
            this._onMonitorsChanged.bind(this));

        if (global.settings.get_boolean('session-locked-state')) {
            _log('ScreenShield: Restoring locked state from previous session');
            this._backupLockerCall('ReleaseGrabs', null, () => {
                this.lock(true);
            }, true);

        }
    }

    _setState(newState) {
        if (this._state === newState)
            return;

        const validTransitions = {
            [State.HIDDEN]: [State.SHOWN, State.LOCKED],
            [State.SHOWN]: [State.LOCKED, State.HIDDEN],
            [State.LOCKED]: [State.UNLOCKING, State.HIDDEN],
            [State.UNLOCKING]: [State.LOCKED, State.HIDDEN]
        };

        if (!validTransitions[this._state] || !validTransitions[this._state].includes(newState)) {
            global.logError(`ScreenShield: Invalid state transition ${this._state} -> ${newState}`);
            return;
        }

        let oldState = this._state;
        this._state = newState;
        _log(`ScreenShield: State ${oldState} -> ${newState}`);

        let locked = newState === State.LOCKED || newState === State.UNLOCKING;
        let wasLocked = oldState === State.LOCKED || oldState === State.UNLOCKING;
        if (locked !== wasLocked && !Meta.is_wayland_compositor()) {
            global.settings.set_boolean('session-locked-state', locked);
        }

        this._syncInhibitor();
    }

    /**
     * _onCapturedEvent:
     *
     * Handle all input events via stage capture.
     * This is connected to global.stage's captured-event signal when active.
     */
    _onCapturedEvent(actor, event) {
        let type = event.type();

        if (type !== Clutter.EventType.MOTION &&
            type !== Clutter.EventType.BUTTON_PRESS &&
            type !== Clutter.EventType.KEY_PRESS) {
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.MOTION) {
            this._updatePointerMonitor();

            if (!this.isAwake() && !this._motionExceedsThreshold(event))
                return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.KEY_PRESS) {
            let symbol = event.get_key_symbol();

            // Escape key cancels if not locked
            if (symbol === Clutter.KEY_Escape && !this.isLocked()) {
                this.deactivate();
                return Clutter.EVENT_STOP;
            }
        }

        // Wake up on user activity
        let wasLocked = this._state === State.LOCKED;
        let wasShown = this._state === State.SHOWN;
        this.simulateUserActivity();

        if (wasShown)
            return Clutter.EVENT_STOP;

        // Forward the initial keypress that woke the unlock dialog,
        // before the entry has focus.
        if (wasLocked && type === Clutter.EventType.KEY_PRESS) {
            let unichar = event.get_key_unicode();
            if (GLib.unichar_isprint(unichar)) {
                this._dialog.addCharacter(unichar);
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    showUnlockDialog() {
        if (this._state !== State.LOCKED)
            return;

        _log('ScreenShield: Showing unlock dialog');

        this._clearClipboards();

        this._setState(State.UNLOCKING);

        this._lastPointerMonitor = global.display.get_current_monitor();
        Main.setActionMode(this, Cinnamon.ActionMode.UNLOCK_SCREEN);

        global.stage.show_cursor();

        if (!this._dialog.initializePam()) {
            global.logError('ScreenShield: PAM initialization failed, deactivating screensaver');
            this._hideShield(false);
            return;
        }

        this._dialog._updateLayoutIndicator();
        this._dialog.opacity = 0;
        this._dialog.show();

        this._positionUnlockDialog();

        this._keyboardBox.show();
        this._positionKeyboardBox();

        this._dialog.ease({
            opacity: 255,
            duration: FADE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD
        });

        this._onWake();
    }

    hideUnlockDialog() {
        if (this._state !== State.UNLOCKING)
            return;

        _log('ScreenShield: Hiding unlock dialog');

        this._hideScreensaverKeyboard();
        this._keyboardBox.hide();
        this._clearClipboards();
        this._lastMotionX = -1;
        this._lastMotionY = -1;

        this._dialog.ease({
            opacity: 0,
            duration: FADE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                this._dialog.hide();

                this._setState(State.LOCKED);

                Main.setActionMode(this, Cinnamon.ActionMode.LOCK_SCREEN);

                global.stage.hide_cursor();
                this._onSleep();
            }
        });
    }

    _clearClipboards() {
        let clipboard = St.Clipboard.get_default();
        clipboard.set_text(St.ClipboardType.PRIMARY, '');
        clipboard.set_text(St.ClipboardType.CLIPBOARD, '');
    }

    lock(immediate = false, awayMessage = null, callback = null) {
        if (this.isLocked() || this._activationPending) {
            _log('ScreenShield: Already locked or activation pending, ignoring lock request');
            if (callback)
                callback(this.isLocked());
            return;
        }

        this._awayMessage = awayMessage;

        _log(`ScreenShield: Locking screen (immediate=${immediate})`);

        if (this._state === State.HIDDEN) {
            this.activate(immediate, (success) => {
                if (success) {
                    this._stopLockDelay();
                    this._setLocked();
                }
                if (callback)
                    callback(success);
            });
        } else {
            this._stopLockDelay();
            this._setLocked();
            if (callback)
                callback(true);
        }
    }

    _setLocked() {
        if (this.isLocked())
            return;

        this._dialog.saveSystemLayout();
        this._setState(State.LOCKED);
        this._loginManager.setLockedHint(true);
        this.emit('locked');
    }

    unlock() {
        if (!this.isLocked())
            return;

        _log('ScreenShield: Unlocking screen');
        this._loginManager.setLockedHint(false);

        this._dialog.hide();

        this._hideShield(true);
    }

    activate(immediate = false, lock_callback = null) {
        if (this._state !== State.HIDDEN || this._activationPending) {
            _log('ScreenShield: Already active or activation pending');
            return;
        }

        _log(`ScreenShield: Activating screensaver (immediate=${immediate})`);

        this._lastMotionX = -1;
        this._lastMotionY = -1;
        this._activationTime = GLib.get_monotonic_time();
        this._allowFloating = this._settings.get_boolean('floating-widgets');

        this._activationPending = true;

        Main.dismissInternalModals();
        Main.magnifier.disableForScreensaver()

        _log('ScreenShield: requesting screensaver modal grab');
        Main.pushScreensaverModal(this, global.get_current_time(), Cinnamon.ActionMode.LOCK_SCREEN,
            (success) => {
                this._activationPending = false;

                if (success) {
                    _log('ScreenShield: modal grab acquired, finishing activation');

                    if (this._finishActivation(immediate)) {
                        if (lock_callback)
                            lock_callback(true);

                        return;
                    } else {
                        Main.popModal(this);
                    }
                }

                global.logWarning('ScreenShield: Failed to acquire modal grab (or cancelled)');
                this._activationTime = 0;
                this._syncInhibitor();
                if (lock_callback)
                    lock_callback(false);
            });
    }

    _finishActivation(immediate) {
        try {
            this._createBackgrounds();

            this._capturedEventId = global.stage.connect('captured-event',
                this._onCapturedEvent.bind(this));

            global.stage.hide_cursor();

            if (Main.deskletContainer)
                Main.deskletContainer.actor.hide();

            global.stage.set_child_above_sibling(this._screenShieldGroup, null);
            this._screenShieldGroup.show();
            this.show();

            if (immediate) {
                this.opacity = 255;
                this._activateBackupLocker();
                this._scheduleWidgetLoading();
            } else {
                this.opacity = 0;
                this.ease({
                    opacity: 255,
                    duration: FADE_TIME,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => {
                        this._activateBackupLocker();
                        this._scheduleWidgetLoading();
                    }
                });
            }

            this._setState(State.SHOWN);
            this._startLockDelay();
            return true;
        } catch (e) {
            global.logError(`ScreenShield: error during activation: ${e.message}`);

            if (this._capturedEventId) {
                global.stage.disconnect(this._capturedEventId);
                this._capturedEventId = 0;
            }

            global.stage.show_cursor();

            if (Main.deskletContainer)
                Main.deskletContainer.actor.show();

            this._screenShieldGroup.hide();
            this.hide();
            this._destroyBackgrounds();

            return false;
        }
    }

    _startLockDelay() {
        this._stopLockDelay();

        if (!this._settings.get_boolean('lock-enabled'))
            return;

        let lockDelay = this._settings.get_uint('lock-delay');

        if (lockDelay === 0) {
            this._setLocked();
        } else {
            this._lockTimeoutId = GLib.timeout_add_seconds(
                GLib.PRIORITY_DEFAULT,
                lockDelay,
                this._onLockDelayTimeout.bind(this)
            );
        }
    }

    _stopLockDelay() {
        if (this._lockTimeoutId) {
            GLib.source_remove(this._lockTimeoutId);
            this._lockTimeoutId = 0;
        }
    }

    _onLockDelayTimeout() {
        this._lockTimeoutId = 0;
        this._setLocked();
        return GLib.SOURCE_REMOVE;
    }

    simulateUserActivity() {
        if (this._state === State.LOCKED) {
            this.showUnlockDialog();
        } else if (this._state === State.SHOWN) {
            this.deactivate();
        }
    }

    deactivate() {
        if (this.isLocked()) {
            _log('ScreenShield: Cannot deactivate while locked');
            return;
        }

        if (this._activationPending) {
            _log('ScreenShield: Cancelling pending activation');
            global.end_modal(global.get_current_time());
            return;
        }

        this._stopLockDelay();
        this._hideShield(false);
    }

    _hideShield(emitUnlocked) {
        this._deactivating = true;
        this._hideScreensaverKeyboard();
        this._keyboardBox.hide();
        this._backupLockerCall('Unlock', null);
        this._dialog.concealPassword();

        if (emitUnlocked)
            this._dialog.restoreSystemLayout();

        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }

        this.ease({
            opacity: 0,
            duration: FADE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                try {
                    Main.popModal(this);
                    this.hide();
                    this._screenShieldGroup.hide();
                    this._destroyAllWidgets();
                    this._destroyBackgrounds();

                    if (Main.deskletContainer)
                        Main.deskletContainer.actor.show();
                } finally {
                    global.stage.show_cursor();
                    this._activationTime = 0;
                    this._setState(State.HIDDEN);
                    this._deactivating = false;
                    Main.magnifier.enableForScreensaver();

                    if (emitUnlocked)
                        this.emit('unlocked');
                }
            }
        });
    }

    _onSwitchUser() {
        Util.switchToGreeter();
    }

    isLocked() {
        return this._state === State.LOCKED || this._state === State.UNLOCKING;
    }

    isActive() {
        return this._state !== State.HIDDEN;
    }

    isAwake() {
        return this._state === State.UNLOCKING;
    }

    getActiveTime() {
        if (this._activationTime > 0)
            return Math.floor((GLib.get_monotonic_time() - this._activationTime) / 1000000);
        return 0;
    }

    _syncInhibitor() {
        let lockEnabled = this._settings.get_boolean('lock-enabled');
        let lockDisabled = Main.lockdownSettings.get_boolean('disable-lock-screen');
        let shouldInhibit = (this._state === State.HIDDEN || this._activationPending) &&
                            lockEnabled && !lockDisabled;

        if (shouldInhibit && !this._inhibitor) {
            _log('ScreenShield: Acquiring sleep inhibitor');
            this._loginManager.inhibit('Cinnamon needs to lock the screen', (inhibitor) => {
                if (!inhibitor) {
                    global.logWarning('ScreenShield: Failed to acquire sleep inhibitor');
                    return;
                }

                // Re-check after async - conditions may have changed
                let stillNeeded = (this._state === State.HIDDEN || this._activationPending) &&
                                  this._settings.get_boolean('lock-enabled') &&
                                  !Main.lockdownSettings.get_boolean('disable-lock-screen');
                if (stillNeeded) {
                    this._inhibitor = inhibitor;
                    _log('ScreenShield: Sleep inhibitor acquired');
                } else {
                    _log('ScreenShield: Sleep inhibitor no longer needed, releasing immediately');
                    inhibitor.close(null);
                }
            });
        } else if (!shouldInhibit && this._inhibitor) {
            _log('ScreenShield: Releasing sleep inhibitor');
            this._inhibitor.close(null);
            this._inhibitor = null;
        }
    }

    _prepareForSleep(aboutToSuspend) {
        if (aboutToSuspend) {
            _log('ScreenShield: System suspending');

            let lockOnSuspend = this._powerSettings.get_boolean('lock-on-suspend');
            if (lockOnSuspend && !this.isLocked()) {
                this.lock(true);
            }
        } else {
            _log('ScreenShield: System resuming');

            if (this._state === State.LOCKED) {
                this.showUnlockDialog();
            }
        }
    }

    _onSessionLock() {
        _log('ScreenShield: Received lock signal from LoginManager');
        this.lock(true);
    }

    _onSessionUnlock() {
        _log(`ScreenShield: Received unlock signal from LoginManager (state=${this._state}, isLocked=${this.isLocked()})`);
        if (this.isLocked()) {
            this.unlock();
        } else if (this._state !== State.HIDDEN) {
            this.deactivate();
        }
    }

    _onSessionActiveChanged(lm, active) {
        _log(`ScreenShield: Received active-changed signal from LoginManager (active=${active}, state=${this._state})`);
        if (!active)
            return;
        if (this._deactivating)
            return;
        if (this._state === State.LOCKED) {
            this.showUnlockDialog();
        }
    }

    _motionExceedsThreshold(event) {
        let [x, y] = event.get_coords();

        if (this._lastMotionX < 0 || this._lastMotionY < 0) {
            this._lastMotionX = x;
            this._lastMotionY = y;
            return false;
        }

        let distance = Math.max(Math.abs(this._lastMotionX - x),
                                Math.abs(this._lastMotionY - y));
        return distance >= MOTION_THRESHOLD;
    }

    _updatePointerMonitor() {
        let currentMonitor = global.display.get_current_monitor();

        if (this._lastPointerMonitor !== currentMonitor) {
            this._lastPointerMonitor = currentMonitor;

            if (this._state === State.UNLOCKING && this._dialog.visible) {
                this._positionUnlockDialog();
            }

            if (this._keyboardBox.visible)
                this._positionKeyboardBox();

            if (this.isAwake()) {
                _log(`ScreenShield: Repositioning ${this._widgets.length} widgets to monitor ${currentMonitor}`);
                for (let widget of this._widgets) {
                    widget.applyAwakePosition(currentMonitor);
                    this._positionWidgetByState(widget);
                }
            }

            this._positionInfoPanel();
        }
    }

    _getCurrentMonitor() {
        let monitorIndex = global.display.get_current_monitor();
        return Main.layoutManager.monitors[monitorIndex] || Main.layoutManager.primaryMonitor;
    }

    _positionUnlockDialog() {
        if (!this._dialog)
            return;

        let monitor = this._getCurrentMonitor();
        if (!monitor)
            return;

        // When keyboard is visible, center dialog in the remaining space
        let availableHeight = monitor.height;
        let yOffset = monitor.y;
        if (this._oskVisible) {
            let size = Main.virtualKeyboardManager.getKeyboardSize();
            let kbHeight = Math.floor(monitor.height / size);
            let top = Main.virtualKeyboardManager.getKeyboardPosition() === 'top';

            availableHeight = monitor.height - kbHeight;
            if (top)
                yOffset = monitor.y + kbHeight;
        }

        this._dialogBin.set_position(monitor.x, yOffset);
        this._dialogBin.set_size(monitor.width, availableHeight);

        _log(`ScreenShield: Centering unlock dialog in ${monitor.width}x${availableHeight} at ${monitor.x},${yOffset}`);
    }

    _toggleScreensaverKeyboard() {
        if (this._oskVisible)
            this._hideScreensaverKeyboard();
        else
            this._showScreensaverKeyboard();
    }

    _showScreensaverKeyboard() {
        if (this._oskVisible)
            return;

        this._bottomButtonLayout.hide();
        Main.virtualKeyboardManager.openForScreensaver(this._keyboardBox, this);
        this._oskVisible = true;
        this._positionKeyboardBox();
        this._positionUnlockDialog();
    }

    _hideScreensaverKeyboard() {
        if (!this._oskVisible)
            return;

        Main.virtualKeyboardManager.closeForScreensaver();
        this._oskVisible = false;
        this._bottomButtonLayout.show();
        this._positionKeyboardBox();
        this._positionUnlockDialog();
    }

    _positionKeyboardBox() {
        let monitor = this._getCurrentMonitor();
        if (!monitor)
            return;

        if (this._oskVisible) {
            let size = Main.virtualKeyboardManager.getKeyboardSize();
            let top = Main.virtualKeyboardManager.getKeyboardPosition() === 'top';

            let height = Math.floor(monitor.height / size);
            let y = top ? monitor.y : monitor.y + monitor.height - height;

            this._keyboardBox.set_position(monitor.x, y);
            this._keyboardBox.set_size(monitor.width, height);

            let keyboard = Main.virtualKeyboardManager.keyboardActor;
            if (keyboard) {
                keyboard.width = monitor.width;
                keyboard.height = height;
            }
        } else {
            let [, natWidth] = this._bottomButtonLayout.get_preferred_width(-1);
            let [, natHeight] = this._bottomButtonLayout.get_preferred_height(natWidth);
            let padding = 24 * global.ui_scale;

            let x = monitor.x + (monitor.width - natWidth) / 2;
            let y = monitor.y + monitor.height - natHeight - padding;

            this._keyboardBox.set_position(x, y);
            this._keyboardBox.set_size(natWidth, natHeight);
        }
    }

    _onMonitorsChanged() {
        if (this._state === State.HIDDEN)
            return;

        _log('ScreenShield: Monitors changed, updating backgrounds and layout');

        this._createBackgrounds();

        this._positionInfoPanel();

        for (let widget of this._widgets)
            this._positionWidgetByState(widget);

        if (this._keyboardBox.visible)
            this._positionKeyboardBox();

        if (this._state === State.UNLOCKING && this._dialog.visible) {
            this._lastPointerMonitor = -1;
            this._updatePointerMonitor();
        }
    }

    _positionWidget(widget, monitor, position) {
        // Divide monitor into 3x3 grid
        let sectorWidth = monitor.width / 3;
        let sectorHeight = monitor.height / 3;

        // St.Align values map directly to sector indices (START=0, MIDDLE=1, END=2)
        let x = monitor.x + (position.halign * sectorWidth);
        let y = monitor.y + (position.valign * sectorHeight);

        // The widget centers its own content within the sector, so widgets
        // that change size re-center during layout rather than needing to be
        // repositioned from here.
        widget.set_position(x, y);
        widget.set_size(sectorWidth, sectorHeight);

        widget.ease({
            opacity: 255,
            duration: FADE_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _scheduleWidgetLoading() {
        this._cancelWidgetLoading();

        this._widgetLoadTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            WIDGET_LOAD_DELAY,
            () => {
                this._widgetLoadTimeoutId = 0;
                this._startLoadingWidgets();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _startLoadingWidgets() {
        this._createInfoPanel();

        if (_widgetRegistry.length === 0) {
            _log('ScreenShield: No widgets to load');
            return;
        }

        let widgetIndex = 0;

        this._widgetLoadIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (widgetIndex >= _widgetRegistry.length) {
                this._widgetLoadIdleId = 0;
                return GLib.SOURCE_REMOVE;
            }

            try {
                let widgetClass = _widgetRegistry[widgetIndex];
                if (widgetClass !== AlbumArtWidget.AlbumArtWidget ||
                    this._settings.get_boolean('show-album-art') ||
                    this._settings.get_boolean('allow-media-control')) {
                    let widget = new widgetClass(this._awayMessage);
                    this._addScreenShieldWidget(widget);
                }
            } catch (e) {
                global.logError(`ScreenShield: Failed to load widget ${widgetIndex}: ${e.message}`);
            }

            widgetIndex++;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _cancelWidgetLoading() {
        if (this._widgetLoadTimeoutId) {
            GLib.source_remove(this._widgetLoadTimeoutId);
            this._widgetLoadTimeoutId = 0;
        }

        if (this._widgetLoadIdleId) {
            GLib.source_remove(this._widgetLoadIdleId);
            this._widgetLoadIdleId = 0;
        }
    }

    _addScreenShieldWidget(widget) {
        this._validateAwakePosition(widget);

        if (this.isAwake() || !this._allowFloating) {
            let currentMonitor = global.display.get_current_monitor();
            widget.applyAwakePosition(currentMonitor);
            if (this.isAwake()) {
                widget.onAwake();
            }
        } else {
            this._assignRandomPositionToWidget(widget);
            widget.applyNextPosition();

            if (this._widgets.length !== 0) {
                this._startFloatTimer();
            }
        }

        this._widgets.push(widget);

        this.add_child(widget);
        // Set the initial opacity to 0 so the widget doesn't show before
        // the animation starts
        widget.opacity = 0;

        this._positionWidgetByState(widget);

        widget.onScreensaverActivated();
    }

    _validateAwakePosition(widget) {
        let pos = widget.getAwakePosition();
        let posKey = `${pos.halign}:${pos.valign}`;

        if (this._usedAwakePositions.has(posKey)) {
            let newPos = this._findAvailableAwakePosition();
            if (newPos) {
                global.logWarning(`ScreenShield: Widget awake position ${posKey} conflicts, ` +
                    `reassigning to ${newPos.halign}:${newPos.valign}`);
                widget.setAwakePosition(0, newPos.halign, newPos.valign);
                posKey = `${newPos.halign}:${newPos.valign}`;
            } else {
                global.logWarning(`ScreenShield: No available awake position for widget, ` +
                    `using conflicting position ${posKey}`);
            }
        }

        this._usedAwakePositions.add(posKey);
    }

    _findAvailableAwakePosition() {
        let alignments = [St.Align.START, St.Align.MIDDLE, St.Align.END];

        for (let halign of alignments) {
            for (let valign of alignments) {
                let posKey = `${halign}:${valign}`;
                if (!this._usedAwakePositions.has(posKey)) {
                    return { halign, valign };
                }
            }
        }

        return null;
    }

    _destroyAllWidgets() {
        this._cancelWidgetLoading();

        this._stopFloatTimer();
        this._destroyInfoPanel();
        for (let widget of this._widgets) {
            try {
                widget.onScreensaverDeactivated();
            } catch (e) {
                global.logError(`ScreenShield: Failed to deactivate widget: ${e.message}`);
            }
            widget.destroy();
        }

        this._widgets = [];

        this._usedAwakePositions.clear();
        this._usedAwakePositions.add(`${St.Align.MIDDLE}:${St.Align.MIDDLE}`);  // Reserved for unlock dialog
        this._usedFloatPositions.clear();
    }

    _createInfoPanel() {
        if (this._infoPanel)
            return;

        this._infoPanel = new InfoPanel.InfoPanel();
        this._infoPanelBin = new St.Bin({ x_fill: false,
                                          y_fill: false,
                                          x_align: St.Align.END,
                                          y_align: St.Align.START,
                                          child: this._infoPanel });
        this.add_child(this._infoPanelBin);
        this._positionInfoPanel();
        this._infoPanel.onScreensaverActivated();
    }

    _destroyInfoPanel() {
        if (this._infoPanel) {
            this._infoPanel.onScreensaverDeactivated();
            this._infoPanel.destroy();
            this._infoPanelBin.destroy();
            this._infoPanelBin = null;
            this._infoPanel = null;
        }
    }

    _positionInfoPanel() {
        if (!this._infoPanel)
            return;

        let monitor = this._getCurrentMonitor();
        if (!monitor)
            return;

        // Inset the bin by the padding and let it anchor the panel to the
        // top-right corner, so the panel re-anchors itself as its content
        // changes size rather than being repositioned from JS.
        let padding = 12 * global.ui_scale;

        this._infoPanelBin.set_position(monitor.x + padding, monitor.y + padding);
        this._infoPanelBin.set_size(monitor.width - (padding * 2),
                                    monitor.height - (padding * 2));
    }

    _positionWidgetByState(widget) {
        let pos = widget.getCurrentPosition();
        let monitor = Main.layoutManager.monitors[pos.monitor];

        if (!monitor)
            monitor = Main.layoutManager.primaryMonitor;

        if (monitor) {
            widget.ease({
                opacity: 0,
                duration: FADE_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: () => this._positionWidget(widget, monitor, pos),
            });
        }
    }

    _startFloatTimer() {
        this._stopFloatTimer();

        // Don't start if floating is disabled or no floating widgets
        if (!this._allowFloating || this._widgets.length === 0)
            return;

        let interval = DEBUG_FLOAT ? 5 : FLOAT_TIMER_INTERVAL;

        this._floatTimerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            interval,
            this._onFloatTimer.bind(this)
        );

        _log(`ScreenShield: Started float timer (${interval} seconds)`);
    }

    _stopFloatTimer() {
        if (this._floatTimerId) {
            GLib.source_remove(this._floatTimerId);
            this._floatTimerId = 0;
        }
    }

    _onFloatTimer() {
        this._floatersNeedUpdate = true;
        this._updateFloaters();
        return GLib.SOURCE_CONTINUE;
    }

    _updateFloaters() {
        if (!this._floatersNeedUpdate || this._widgets.length === 0)
            return;

        if (this.isAwake() || !this._allowFloating) {
            this._floatersNeedUpdate = false;
            return;
        }

        this._assignRandomPositions();

        for (let widget of this._widgets) {
            widget.applyNextPosition();
            this._positionWidgetByState(widget);
        }

        this._floatersNeedUpdate = false;
    }

    _assignRandomPositionToWidget(widget) {
        // Build list of available positions (excluding already used)
        let availablePositions = [];
        let nMonitors = Main.layoutManager.monitors.length;
        let alignments = [St.Align.START, St.Align.MIDDLE, St.Align.END];

        for (let monitor = 0; monitor < nMonitors; monitor++) {
            for (let halign of alignments) {
                for (let valign of alignments) {
                    let posKey = `${monitor}:${halign}:${valign}`;
                    if (!this._usedFloatPositions.has(posKey)) {
                        availablePositions.push({ monitor, halign, valign, key: posKey });
                    }
                }
            }
        }

        if (availablePositions.length === 0) {
            // All positions used, just pick a random one
            let monitor = Math.floor(Math.random() * nMonitors);
            let halign = alignments[Math.floor(Math.random() * 3)];
            let valign = alignments[Math.floor(Math.random() * 3)];
            widget.setNextPosition(monitor, halign, valign);
            return;
        }

        let idx = Math.floor(Math.random() * availablePositions.length);
        let pos = availablePositions[idx];
        widget.setNextPosition(pos.monitor, pos.halign, pos.valign);
        this._usedFloatPositions.add(pos.key);
    }

    _assignRandomPositions() {
        this._usedFloatPositions.clear();

        for (let widget of this._widgets) {
            this._assignRandomPositionToWidget(widget);
        }
    }

    _onWake() {
        _log('ScreenShield: Waking up');

        this._stopFloatTimer();

        let currentMonitor = global.display.get_current_monitor();
        for (let widget of this._widgets) {
            widget.applyAwakePosition(currentMonitor);
            widget.onAwake();
            this._positionWidgetByState(widget);
        }

        if (this._infoPanel)
            this._infoPanel.onWake();
    }

    _onSleep() {
        _log('ScreenShield: Going to sleep');

        for (let widget of this._widgets) {
            widget.onSleep();
        }

        if (this._infoPanel)
            this._infoPanel.onSleep();

        this._startFloatTimer();
        this._floatersNeedUpdate = true;
        this._updateFloaters();
    }

    _activateBackupLocker() {
        let stageXid = global.get_stage_xwindow();
        let [termTty, sessionTty] = Util.getTtyVals();
        this._backupLockerCall('Lock',
            GLib.Variant.new('(tuu)', [stageXid, termTty, sessionTty]));
    }

    _backupLockerCall(method, params, callback, noAutoStart = false) {
        // BackupLocker is only useful for x11 sessions at the moment.
        if (Meta.is_wayland_compositor()) {
            _log(`ScreenShield: Skipping BackupLocker.${method} call on Wayland`);
            if (callback)
                callback();
            return;
        }

        Gio.DBus.session.call(
            'org.cinnamon.BackupLocker',
            '/org/cinnamon/BackupLocker',
            'org.cinnamon.BackupLocker',
            method,
            params,
            null,
            noAutoStart ? Gio.DBusCallFlags.NO_AUTO_START : Gio.DBusCallFlags.NONE,
            5000,
            null,
            (connection, result) => {
                try {
                    connection.call_finish(result);
                } catch (e) {
                    global.logWarning(`ScreenShield: BackupLocker.${method} failed: ${e.message}`);
                }
                if (callback)
                    callback();
            }
        );
    }

    _createBackgrounds() {
        this._destroyBackgrounds();

        let nMonitors = Main.layoutManager.monitors.length;

        for (let i = 0; i < nMonitors; i++) {
            let monitor = Main.layoutManager.monitors[i];
            let background = Meta.create_background_for_monitor(global.display, i);
            if (!background)
                continue;

            background.reactive = false;

            background.set_position(monitor.x, monitor.y);
            background.set_size(monitor.width, monitor.height);

            let effect = new Clutter.BrightnessContrastEffect();
            effect.set_brightness(-0.7);  // Darken by 70%
            background.add_effect(effect);

            this._backgroundLayer.add_child(background);

            this._backgrounds.push(background);
        }
    }

    _destroyBackgrounds() {
        for (let bg of this._backgrounds) {
            bg.destroy();
        }
        this._backgrounds = [];
    }

    vfunc_destroy() {
        this._stopLockDelay();
        this._cancelWidgetLoading();
        this._backupLockerCall('Unlock', null);

        if (this._inhibitor) {
            this._inhibitor.close(null);
            this._inhibitor = null;
        }

        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }

        this._destroyBackgrounds();
        this._destroyAllWidgets();

        if (this._nameBlocker) {
            this._nameBlocker.destroy();
            this._nameBlocker = null;
        }

        super.vfunc_destroy();
    }
});
