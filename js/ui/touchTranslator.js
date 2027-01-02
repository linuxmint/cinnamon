// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

const Cinnamon = imports.gi.Cinnamon;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Meta = imports.gi.Meta;
const St = imports.gi.St;

const DND = imports.ui.dnd;
const Main = imports.ui.main;

/**
 * TouchTranslator:
 *
 * The panel, applets, menus and dialogs only listen for pointer events. The X
 * server emulates those for touchscreens, but nothing does in a Wayland session.
 * This makes the first finger that touches Cinnamon's own UI act as a pointer
 * with the primary button held down. Windows get their touch events natively.
 *
 * Dragging vertically over something that can be scrolled is the exception. It
 * gives up the press and scrolls.
 */
var TouchTranslator = class {
    constructor() {
        const seat = Clutter.get_default_backend().get_default_seat();

        this._pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._touchId = 0; // the touch point currently acting as the pointer
        this._discardClick = false; // the touch was cancelled, its release is still to come

        this._scrollAdjustment = null; // what this touch can scroll
        this._scrolling = false; // whether it does
        this._startX = 0;
        this._startY = 0;
        this._lastY = 0;

        global.stage.connect('captured-event', (actor, event) => this._onCapturedEvent(event));
    }

    _onCapturedEvent(event) {
        switch (event.type()) {
        case Clutter.EventType.TOUCH_BEGIN:
            return this._onTouchBegin(event);
        case Clutter.EventType.TOUCH_UPDATE:
            if (!this._isTracked(event))
                return Clutter.EVENT_PROPAGATE;

            this._onTouchUpdate(event);
            return Clutter.EVENT_STOP;
        case Clutter.EventType.TOUCH_END:
            if (!this._isTracked(event))
                return Clutter.EVENT_PROPAGATE;

            this._release();
            return Clutter.EVENT_STOP;
        case Clutter.EventType.TOUCH_CANCEL:
            if (!this._isTracked(event))
                return Clutter.EVENT_PROPAGATE;

            this._cancel(event.get_device());
            return Clutter.EVENT_STOP;
        case Clutter.EventType.BUTTON_PRESS:
            // Cancelled before the translated press got here.
            return this._discardClick ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        case Clutter.EventType.BUTTON_RELEASE:
            if (!this._discardClick)
                return Clutter.EVENT_PROPAGATE;

            this._discardClick = false;
            return Clutter.EVENT_STOP;
        case Clutter.EventType.ENTER:
        case Clutter.EventType.LEAVE:
            // Touch points have their own crossing events. An actor gets a
            // leave event as soon as the finger is lifted, which is before the
            // translated button release. To the actor that looks like the
            // pointer left with the button still down, so some ignore the
            // release. The translated pointer has crossing events as well, and
            // those are in the right order.
            return Cinnamon.get_event_touch_id(event) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _onTouchBegin(event) {
        // The end of the previous touch never arrived. Don't leave the button
        // stuck.
        if (this._isTracked(event))
            this._release();

        // Only one finger at a time can be the pointer.
        if (this._touchId || !this._isForCinnamon(event))
            return Clutter.EVENT_PROPAGATE;

        this._touchId = Cinnamon.get_event_touch_id(event);
        this._scrollAdjustment = this._findScrollAdjustment(event.get_source());
        this._scrolling = false;
        [this._startX, this._startY] = event.get_coords();
        this._move(event);
        this._setButton(Clutter.ButtonState.PRESSED);
        return Clutter.EVENT_STOP;
    }

    _onTouchUpdate(event) {
        if (!this._scrollAdjustment) {
            this._move(event);
            return;
        }

        const [x, y] = event.get_coords();

        if (!this._scrolling) {
            const dx = Math.abs(x - this._startX);
            const dy = Math.abs(y - this._startY);

            // Hold the motion back until the direction is clear, otherwise it
            // could start a drag.
            if (Math.max(dx, dy) <= Gtk.Settings.get_default().gtk_dnd_drag_threshold)
                return;

            if (dx >= dy) {
                this._scrollAdjustment = null;
                this._move(event);
                return;
            }

            this._scrolling = true;
            this._scrollAdjustment.remove_transition('value');
            this._discardPress(event.get_device());
        } else {
            this._scrollAdjustment.value -= y - this._lastY;
        }

        this._lastY = y;
    }

    // The adjustment of the innermost view around @actor that has something to
    // scroll vertically, or null.
    _findScrollAdjustment(actor) {
        for (; actor; actor = actor.get_parent()) {
            // Is dragged like with a pointer.
            if (actor instanceof St.ScrollBar)
                return null;

            if (!(actor instanceof St.ScrollView) || !actor.get_mouse_scrolling())
                continue;

            const adjustment = actor.get_vscroll_bar().get_adjustment();
            if (adjustment.upper - adjustment.lower > adjustment.page_size)
                return adjustment;
        }

        return null;
    }

    _isTracked(event) {
        return this._touchId !== 0 && Cinnamon.get_event_touch_id(event) === this._touchId;
    }

    _isForCinnamon(event) {
        // All input is Cinnamon's while a menu or dialog is open. Touching a
        // window has to close the menu.
        if (Main.modalCount > 0)
            return true;

        for (let actor = event.get_source(); actor; actor = actor.get_parent()) {
            if (actor instanceof Meta.WindowActor)
                return false;
        }

        return true;
    }

    _move(event) {
        const [x, y] = event.get_coords();
        this._pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    }

    _setButton(state) {
        this._pointer.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, state);
    }

    _release() {
        // The button was already released when the scrolling started.
        if (!this._scrolling)
            this._setButton(Clutter.ButtonState.RELEASED);

        this._endTouch();
    }

    // The touch turned out to be unintentional, for example a palm.
    _cancel(device) {
        if (!this._scrolling)
            this._discardPress(device);

        this._endTouch();
    }

    _endTouch() {
        this._touchId = 0;
        this._scrollAdjustment = null;
        this._scrolling = false;
    }

    // Releases the button without that counting as a click.
    _discardPress(device) {
        DND.cancelPress();

        const grabActor = device.get_grabbed_actor();
        if (grabActor instanceof St.Button)
            grabActor.fake_release();

        // What still has a grab, such as a slider, needs the release to end it
        // and gets it directly. Otherwise stop it on its way.
        this._discardClick = !device.get_grabbed_actor();
        this._setButton(Clutter.ButtonState.RELEASED);
    }
};
