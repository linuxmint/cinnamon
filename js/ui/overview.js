// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
const Clutter = imports.gi.Clutter;
const GObject = imports.gi.GObject;
const Gtk = imports.gi.Gtk;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Cinnamon = imports.gi.Cinnamon;
const Pango = imports.gi.Pango;

const Gio = imports.gi.Gio;

const Main = imports.ui.main;
const MessageTray = imports.ui.messageTray;
const WorkspacesView = imports.ui.workspacesView;

// ***************
// This shows all of the windows on the current workspace
// ***************

// Time for initial animation going into Overview mode
var ANIMATION_TIME = 200;
var BG_SHADE_BRIGHTNESS = -0.4;

// Height of the strip of minimized-window cards at the bottom of the overview.
const MINIMIZED_CARDS_HEIGHT = 80;

const SHADE_NEUTRAL = 127;

// A touch drag counts as a throw at this many pages per ms, measured over
// the last TOUCH_THROW_WINDOW ms before the finger lifts.
const TOUCH_THROW_VELOCITY = 0.0005;
const TOUCH_THROW_WINDOW = 150;
const SHADE_DIMMED = Math.round(SHADE_NEUTRAL * (1 + BG_SHADE_BRIGHTNESS));

function shadeColor(value) {
    return Clutter.Color.new(value, value, value, 255);
}

const SwipeScrollDirection = WorkspacesView.SwipeScrollDirection;

const SwipeScrollResult = WorkspacesView.SwipeScrollResult;

var Overview = GObject.registerClass({
    Signals: {
        'overview-background-button-press': {},
        'swipe-scroll-begin': {},
        'swipe-scroll-end': { param_types: [GObject.TYPE_INT] },
        'showing': {},
        'shown': {},
        'hiding': {},
        'hidden': {},
    },
}, class Overview extends GObject.Object {
    _init() {
        super._init();
        this._spacing = 0;

        this._group = new St.Widget({ name: 'overview',
                                      reactive: true });
        this._shadeEffect = new Clutter.BrightnessContrastEffect({ name: 'shade' });
        this._shadeEffect.brightness = shadeColor(SHADE_NEUTRAL);
        this._group.add_effect(this._shadeEffect);
        this._group._delegate = this;
        this._group.connect('style-changed', () => {
            let node = this._group.get_theme_node();
            let spacing = node.get_length('spacing');
            if (spacing != this._spacing) {
                this._spacing = spacing;
            }
        });
        this._group.hide();
        Main.switcherGroup.add_actor(this._group);

        this._scrollDirection = SwipeScrollDirection.NONE;
        this._scrollAdjustment = null;
        this._capturedEventId = 0;
        this._buttonPressId = 0;

        this.visible = false;           // animating to overview, in overview, animating out
        this._shown = false;            // show() and not hide()
        this._modal = false;            // have a modal grab
        this.animationInProgress = false;
        this._hideInProgress = false;

        this._windowSwitchTimeoutId = 0;
        this._windowSwitchTimestamp = 0;
        this._lastActiveWorkspaceIndex = -1;
        this._lastHoveredWindow = null;

        this._chosenMinimizedWindow = null; // minimized window to focus once we have hidden the window overview
        this._minimizedCardsReservedHeight = 0; // screen space kept for the cards. Remains at 0 if no cards
        this._minimizedCardsBin = null; // full-width strip containing the minimized cards box
        this._minimizedCardsBox = null; // box holding as many cards as minimized windows, one for each

        Main.layoutManager.connect('monitors-changed', this.hide.bind(this));
    }

    setScrollAdjustment(adjustment, direction) {
        this._scrollAdjustment = adjustment;
        if (this._scrollAdjustment == null)
            this._scrollDirection = SwipeScrollDirection.NONE;
        else
            this._scrollDirection = direction;
    }

    _onButtonPress(actor, event) {
        this.emit('overview-background-button-press');
        if (this._scrollDirection == SwipeScrollDirection.NONE
            || event.get_button() != 1)
            return Clutter.EVENT_PROPAGATE;

        let [stageX, stageY] = event.get_coords();
        this._dragStartX = this._dragX = stageX;
        this._dragStartY = this._dragY = stageY;
        this._dragStartValue = this._scrollAdjustment.value;
        this._lastMotionTime = -1; // used to track "stopping" while swipe-scrolling

        // A finger keeps moving until it lifts, which the time since the
        // last motion can't tell from a throw. Its speed can.
        let source = event.get_source_device();
        this._dragFromTouch = source != null &&
            source.get_device_type() == Clutter.InputDeviceType.TOUCHSCREEN_DEVICE;
        this._dragHistory = [];
        this._capturedEventId = global.stage.connect('captured-event',
            this._onCapturedEvent.bind(this));
        this.emit('swipe-scroll-begin');
        return Clutter.EVENT_STOP;
    }

    _onCapturedEvent(actor, event) {
        let stageX, stageY;
        let threshold = Gtk.Settings.get_default().gtk_dnd_drag_threshold;

        switch(event.type()) {
            case Clutter.EventType.BUTTON_RELEASE:
                [stageX, stageY] = event.get_coords();

                // default to snapping back to the original value
                let newValue = this._dragStartValue;

                let minValue = this._scrollAdjustment.lower;
                let maxValue = this._scrollAdjustment.upper - this._scrollAdjustment.page_size;

                let direction;
                if (this._scrollDirection == SwipeScrollDirection.HORIZONTAL) {
                    direction = stageX > this._dragStartX ? -1 : 1;
                    if (St.Widget.get_default_direction() == St.TextDirection.RTL)
                        direction *= -1;
                } else {
                    direction = stageY > this._dragStartY ? -1 : 1;
                }

                // We default to scroll a full page size; both the first
                // and the last page may be smaller though, so we need to
                // adjust difference in those cases.
                let difference = direction * this._scrollAdjustment.page_size;
                if (this._dragStartValue + difference > maxValue)
                    difference = maxValue - this._dragStartValue;
                else if (this._dragStartValue + difference < minValue)
                    difference = minValue - this._dragStartValue;

                // If the user has moved more than half the scroll
                // difference, we want to "settle" to the new value
                // even if the user stops dragging rather "throws" by
                // releasing during the drag.
                let distance = this._dragStartValue - this._scrollAdjustment.value;
                let dt = (event.get_time() - this._lastMotionTime) / 1000;
                let passedHalf = Math.abs(distance / difference) > 0.5;

                /* Switch to the next page if the scroll amount is more
                   than half the page width or is faster than 25px/s.
                   This number comes from experimental tests. */
                let thrown = this._dragFromTouch
                    ? this._touchDragThrown(event.get_time())
                    : Math.abs(distance) > dt * 25;
                if (thrown || passedHalf) {
                    if (this._dragStartValue + difference >= minValue &&
                        this._dragStartValue + difference <= maxValue)
                        newValue += difference;
                }

                let result;

                // See if the user has moved the mouse enough to trigger
                // a drag
                if (Math.abs(stageX - this._dragStartX) < threshold &&
                    Math.abs(stageY - this._dragStartY) < threshold) {
                    // no motion? It's a click!
                    result = SwipeScrollResult.CLICK;
                    this.emit('swipe-scroll-end', result);
                } else {
                    if (newValue == this._dragStartValue)
                        result = SwipeScrollResult.CANCEL;
                    else
                        result = SwipeScrollResult.SWIPE;

                    // The event capture handler is disconnected
                    // while scrolling to the final position, so
                    // to avoid undesired prelights we raise
                    // the cover pane.
                    this._coverPane.raise_top();
                    this._coverPane.show();

                    this._scrollAdjustment.ease(newValue, {
                        duration: ANIMATION_TIME,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onComplete: () => {
                            this._coverPane.hide();
                            this.emit('swipe-scroll-end', result);
                        }
                    });
                }

                global.stage.disconnect(this._capturedEventId);
                this._capturedEventId = 0;

                return result != SwipeScrollResult.CLICK
                    ? Clutter.EVENT_STOP
                    : Clutter.EVENT_PROPAGATE;

            case Clutter.EventType.MOTION:
                [stageX, stageY] = event.get_coords();
                let dx = this._dragX - stageX;
                let dy = this._dragY - stageY;
                let primary = Main.layoutManager.primaryMonitor;

                this._dragX = stageX;
                this._dragY = stageY;
                this._lastMotionTime = event.get_time();

                if (this._dragFromTouch) {
                    let horizontal = this._scrollDirection == SwipeScrollDirection.HORIZONTAL;
                    this._dragHistory.push([this._lastMotionTime, horizontal ? stageX : stageY]);
                }

                // See if the user has moved the mouse enough to trigger
                // a drag
                if (Math.abs(stageX - this._dragStartX) < threshold &&
                    Math.abs(stageY - this._dragStartY) < threshold)
                    return Clutter.EVENT_STOP;

                if (this._scrollDirection == SwipeScrollDirection.HORIZONTAL) {
                    if (St.Widget.get_default_direction() == St.TextDirection.RTL)
                        this._scrollAdjustment.value -= (dx / primary.width) * this._scrollAdjustment.page_size;
                    else
                        this._scrollAdjustment.value += (dx / primary.width) * this._scrollAdjustment.page_size;
                } else {
                    this._scrollAdjustment.value += (dy / primary.height) * this._scrollAdjustment.page_size;
                }

                return Clutter.EVENT_STOP;

            // Block enter/leave events to avoid prelights
            // during swipe-scroll
            case Clutter.EventType.ENTER:
            case Clutter.EventType.LEAVE:
                return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _touchDragThrown(time) {
        let recent = this._dragHistory.filter(([t]) => time - t <= TOUCH_THROW_WINDOW);
        if (recent.length < 2)
            return false;

        let [startTime, startPos] = recent[0];
        let [endTime, endPos] = recent[recent.length - 1];
        if (endTime == startTime)
            return false;

        let horizontal = this._scrollDirection == SwipeScrollDirection.HORIZONTAL;
        let primary = Main.layoutManager.primaryMonitor;
        let pages = (endPos - startPos) / (horizontal ? primary.width : primary.height);
        let dragged = endPos - (horizontal ? this._dragStartX : this._dragStartY);

        // A finger that turned back before lifting isn't throwing that way.
        return pages * dragged > 0 &&
               Math.abs(pages) / (endTime - startTime) >= TOUCH_THROW_VELOCITY;
    }

    show() {
        if (this._shown || this.animationInProgress)
            return;
        // Do this manually instead of using _syncInputMode, to handle failure
        if (!Main.pushModal(this._group, undefined, undefined, Cinnamon.ActionMode.OVERVIEW,
                            () => this._dismissGrab()))
            return;
        this._modal = true;
        this._shown = true;
        this._animateVisible();

        this._connectButtonPress();
    }

    _connectButtonPress() {
        if (this._buttonPressId > 0)
            return;

        this._buttonPressId = this._group.connect('button-press-event',
            this._onButtonPress.bind(this));
    }

    _disconnectButtonPress() {
        if (this._buttonPressId > 0)
            this._group.disconnect(this._buttonPressId);
        this._buttonPressId = 0;

        if (this._capturedEventId > 0) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
            this.emit('swipe-scroll-end', SwipeScrollResult.CANCEL);
        }
    }

    _animateVisible() {
        if (this.visible || this.animationInProgress)
            return;

        this._prepareVisible();

        this._shadeEffect.brightness = shadeColor(SHADE_NEUTRAL);
        this._group.ease_property('@effects.shade.brightness', shadeColor(SHADE_DIMMED), {
            duration: ANIMATION_TIME * 0.45,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._showDone()
        });
    }

    /**
     * _prepareVisible: puts everything the window selector needs on screen
     * with no animation, so both _animateVisible() and gestureBegin() can
     * start from here.
     */
    _prepareVisible() {
        // The live background is inside global.window_group, which is hidden
        // below, so build a separate one for the overview.
        this._background = Main.createFullScreenBackground();
        this._background.set_position(0, 0);
        this._group.add_actor(this._background);

        this.visible = true;
        this.animationInProgress = true;

        // During transitions, we raise this to the top to avoid having the overview
        // area be reactive; it causes too many issues such as mouseover handlers in the workspaces.
        this._coverPane = new Clutter.Rectangle({ opacity: 0,
                                                  reactive: true });
        this._group.add_actor(this._coverPane);
        this._coverPane.set_position(0, 0);
        this._coverPane.set_size(global.screen_width, global.screen_height);
        this._coverPane.connect('event', () => Clutter.EVENT_STOP);
        this._coverPane.hide();

        Meta.disable_unredirect_for_display(global.display);

        global.window_group.hide();
        this._group.show();

        // Space to keep clear at the bottom for the minimized window cards.
        // This has to be known before the workspaces view is built, because
        // Workspace._init() reads it to size the window previews.
        this._minimizedCardsReservedHeight =
            global.settings.get_boolean('hotcorner-window-overview-show-minimized-cards') &&
            this._getMinimizedWindows().length > 0 ? MINIMIZED_CARDS_HEIGHT : 0;

        this.workspacesView = new WorkspacesView.WorkspacesView();
        Main.switcherGroup.add_actor(this.workspacesView);
        Main.panelManager.disablePanels();

        if (global.settings.get_boolean('hotcorner-window-overview-show-minimized-cards')) {
            this._minimizedCardsBox = new St.BoxLayout({
                style: 'spacing: 8px;',
                vertical: false,
                reactive: false,
            });

            this._minimizedCardsBin = new St.Bin({
                x_align: St.Align.MIDDLE,
                y_align: St.Align.MIDDLE,
            });
            
            this._minimizedCardsBin.set_position(0, global.screen_height - MINIMIZED_CARDS_HEIGHT);
            this._minimizedCardsBin.set_size(global.screen_width, MINIMIZED_CARDS_HEIGHT);
            this._minimizedCardsBin.add_actor(this._minimizedCardsBox);
            Main.switcherGroup.add_actor(this._minimizedCardsBin);
            this._minimizedCardsBin.hide();
        }

        this._coverPane.raise_top();
        this._coverPane.show();

        this.emit('showing');
    }

    // --- gestures that follow the fingers ---------------------------------
    //
    // Opening the selector shades the desktop and moves every window into
    // its grid slot. The caller is TrackedViewAction in
    // ui/gestures/actions.js: begin, then updates, then one end.
    //
    // Workspace.zoomToOverview() checks gestureInProgress to skip its own
    // animation; the first update moves the windows from there.

    get gestureInProgress() {
        return this._gestureAdjustment != null;
    }

    /**
     * _setGestureProgress: holds the shade and every window at @progress
     * between its real position and its grid slot.
     */
    _setGestureProgress(progress) {
        const shade = SHADE_NEUTRAL + (SHADE_DIMMED - SHADE_NEUTRAL) * progress;
        this._shadeEffect.brightness = shadeColor(Math.round(shade));

        if (this.workspacesView)
            this.workspacesView.setGestureProgress(progress);
    }

    /**
     * gestureBegin: starts a swipe, opening a closed selector or closing
     * an open one. The progress must exist before _prepareVisible() runs,
     * since building the workspaces view reads gestureInProgress.
     *
     * Returns: false if the swipe cannot start, in which case do not call
     * gestureUpdate() or gestureEnd().
     */
    gestureBegin() {
        if (this.animationInProgress || this.gestureInProgress || !Main.animations_enabled)
            return false;

        const showing = !this._shown;

        if (showing) {
            if (!Main.pushModal(this._group, undefined, undefined, Cinnamon.ActionMode.OVERVIEW,
                                () => this._dismissGrab()))
                return false;

            this._modal = true;
            this._shown = true;
            this._connectButtonPress();
            this._gestureAdjustment = new St.Adjustment({ value: 0, lower: 0, upper: 1 });
            this._prepareVisible();
        } else {
            this._gestureAdjustment = new St.Adjustment({ value: 1, lower: 0, upper: 1 });
        }

        this._gestureAdjustment.connect('notify::value',
            () => this._setGestureProgress(this._gestureAdjustment.value));

        this.workspacesView.prepareGesture();
        this._setGestureProgress(showing ? 0 : 1);
        this.animationInProgress = true;

        return true;
    }

    /**
     * gestureUpdate: clamps @progress (0 closed to 1 open) so the windows
     * cannot overshoot either end.
     */
    gestureUpdate(progress) {
        if (!this.gestureInProgress)
            return;

        this._gestureAdjustment.value = Math.min(1, Math.max(0, progress));
    }

    /**
     * gestureEnd: animates to @target over @duration ms and commits. Uses
     * ::stopped rather than a completion handler, so an interrupted settle
     * still cleans up.
     */
    gestureEnd(target, duration) {
        if (!this.gestureInProgress)
            return;

        this._gestureAdjustment.ease(target, {
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => this._gestureDone(target),
        });
    }

    /**
     * _gestureDone: commits @target. 1 finishes a normal show; 0 undoes
     * what gestureBegin() prepared, like a finished hide.
     */
    _gestureDone(target) {
        this._gestureAdjustment = null;

        // A click or key can hide the selector while the settle runs,
        // undoing everything this would commit.
        if (!this.visible || this._hideInProgress)
            return;

        if (target >= 0.5) {
            if (this.workspacesView)
                this.workspacesView.endGesture(true);

            this._showDone();
            return;
        }

        // Only pixels moved during the swipe, so undo the rest here.
        this._shown = false;
        this._destroyMinimizedCards();
        this._disconnectButtonPress();
        Main.panelManager.enablePanels();

        if (this.workspacesView) {
            this.workspacesView.endGesture(false);
            this.workspacesView.hide();
        }

        this.emit('hiding');
        this._hideDone();
    }

    hide() {
        if (!this._shown)
            return;

        this._shown = false;
        this._destroyMinimizedCards();
        this._animateNotVisible();

        this._syncInputMode();

        this._disconnectButtonPress();
    }

    // onDismiss handler for Main.dismissInternalModals().
    _dismissGrab() {
        this.hide();
        if (this._modal) {
            Main.popModal(this._group);
            this._modal = false;
        }
    }

    toggle() {
        if (this._shown)
            this.hide();
        else
            this.show();
    }

    _syncInputMode() {
        // We delay input mode changes during animation so that when removing the
        // overview we don't have a problem with the release of a press/release
        // going to an application.
        if (this.animationInProgress)
            return;

        if (this._shown) {
            if (!this._modal) {
                if (Main.pushModal(this._group, undefined, undefined, Cinnamon.ActionMode.OVERVIEW,
                                   () => this._dismissGrab()))
                    this._modal = true;
                else
                    this.hide();
            }
        } else {
            if (this._modal) {
                Main.popModal(this._group);
                this._modal = false;
            }
            else if (global.stage_input_mode == Cinnamon.StageInputMode.FULLSCREEN)
                global.stage_input_mode = Cinnamon.StageInputMode.NORMAL;
        }
    }

    _animateNotVisible() {
        if (this.animationInProgress && !this._hideInProgress) {
            this._hideInProgress = true;
            Main.panelManager.enablePanels();
            this.workspacesView.hide();
            this._coverPane.raise_top();
            this._coverPane.show();
            this.emit('hiding');
            let faded = (SHADE_NEUTRAL - this._shadeEffect.brightness.red) /
                        (SHADE_NEUTRAL - SHADE_DIMMED);
            let progress = 1 - Math.sqrt(1 - faded);
            this._group.ease_property('@effects.shade.brightness', shadeColor(SHADE_NEUTRAL), {
                duration: Math.max(1, ANIMATION_TIME * 0.45 * progress),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => this._hideDone()
            });
            return;
        }

        if (!this.visible || this.animationInProgress)
            return;

        this.animationInProgress = true;
        this._hideInProgress = true;
        Main.panelManager.enablePanels();

        this.workspacesView.hide();

        this._coverPane.raise_top();
        this._coverPane.show();
        this.emit('hiding');

        this._group.ease_property('@effects.shade.brightness', shadeColor(SHADE_NEUTRAL), {
            duration: ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._hideDone()
        });
    }

    _showDone() {
        this.animationInProgress = false;
        this._coverPane.hide();

        this.emit('shown');

        this._syncInputMode();
        global.sync_pointer();
        this._updateMinimizedCards();
    }

    _hideDone() {
        this._group.remove_actor(this._coverPane);
        this._coverPane.destroy();
        this._coverPane = null;

        this._group.remove_actor(this._background);
        this._background.destroy();
        this._background = null;

        Meta.enable_unredirect_for_display(global.display);

        global.window_group.show();

        this.workspacesView.destroy();
        this.workspacesView = null;

        this._group.hide();

        this.visible = false;
        this.animationInProgress = false;
        this._hideInProgress = false;

        this.emit('hidden');

        this._syncInputMode();
        Main.layoutManager._chrome.updateRegions();

        if (this._chosenMinimizedWindow) {
            let win = this._chosenMinimizedWindow;
            this._chosenMinimizedWindow = null;
            Main.activateWindow(win, global.get_current_time());
        }
    }

    _getMinimizedWindows() {
        let minimizedWindows = [];
        let allWindows = global.get_window_actors();
        for (let i = 0; i < allWindows.length; i++) {
            let metaWindow = allWindows[i].meta_window;
            if (metaWindow && metaWindow.minimized)
                minimizedWindows.push(allWindows[i]);
        }
        return minimizedWindows;
    }

    _updateMinimizedCards() {
        if (!this._minimizedCardsBox)
            return;

        if (!global.settings.get_boolean('hotcorner-window-overview-show-minimized-cards')) {
            this._minimizedCardsBin.hide();
            return;
        }

        this._updateMinimizedCardsBox(this._getMinimizedWindows());
    }

    _destroyMinimizedCards() {
        if (!this._minimizedCardsBox)
            return;

        Main.switcherGroup.remove_actor(this._minimizedCardsBin);
        this._minimizedCardsBin.destroy();
        this._minimizedCardsBin = null;
        this._minimizedCardsBox = null;
    }

    _updateMinimizedCardsBox(minimizedWindows) {
        this._minimizedCardsBox.get_children().forEach(card => card.destroy());

        if (minimizedWindows.length === 0) {
            this._minimizedCardsBin.hide();
            return;
        }

        let tracker = Cinnamon.WindowTracker.get_default();

        for (let i = 0; i < minimizedWindows.length; i++) {
            let win = minimizedWindows[i];
            let metaWindow = win.meta_window;
            let app = tracker.get_window_app(metaWindow);

            // Reuse the window captions style so it will always be implemented by any theme
            let card = new St.BoxLayout({
                style_class: 'window-caption',
                vertical: false,
                reactive: true,
            });

            let icon = app ?
                app.create_icon_texture_for_window(28, metaWindow) :
                new St.Icon({ icon_name: 'application-default-icon',
                              icon_type: St.IconType.FULLCOLOR,
                              icon_size: 28 });
            icon.y_align = Clutter.ActorAlign.CENTER;
            card.add_actor(icon);

            let label = new St.Label({ text: app ? app.get_name() : (metaWindow.get_title() || ''),
                                       y_align: Clutter.ActorAlign.CENTER });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            card.add_actor(label);

            card.connect('button-release-event', () => {
                this._chosenMinimizedWindow = metaWindow;
                this.hide();
                return Clutter.EVENT_STOP;
            });

            this._minimizedCardsBox.add_actor(card);
        }

        this._minimizedCardsBin.show();
    }
});
